import {
  verifyJwt,
  signJwt,
  getClientId,
  getAllowedEmail,
  ACCESS_TOKEN_EXPIRY_SECONDS,
} from "@/lib/oauth";

// Longest a session can be kept alive by refreshing before the owner has to
// sign in by email again.
const MAX_SESSION_SECONDS = 90 * 24 * 60 * 60;

async function sha256base64url(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", encoded);
  // base64url encode
  const bytes = new Uint8Array(hash);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Simple in-memory rate limiter for token requests
const tokenAttempts = new Map<string, { count: number; resetAt: number }>();
const TOKEN_RATE_LIMIT = 20; // max requests per window
const TOKEN_RATE_WINDOW = 60 * 1000; // 1 minute

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const entry = tokenAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    tokenAttempts.set(key, { count: 1, resetAt: now + TOKEN_RATE_WINDOW });
    return false;
  }
  entry.count++;
  return entry.count > TOKEN_RATE_LIMIT;
}

export async function POST(request: Request) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (isRateLimited(ip)) {
    return Response.json(
      { error: "rate_limit_exceeded", error_description: "Too many requests" },
      { status: 429 }
    );
  }

  let body: FormData;
  try {
    body = await request.formData();
  } catch {
    return Response.json(
      { error: "invalid_request", error_description: "Body must be form-encoded" },
      { status: 400 }
    );
  }
  const grantType = body.get("grant_type") as string;

  if (grantType === "authorization_code") {
    return handleAuthorizationCode(body);
  }

  if (grantType === "refresh_token") {
    return handleRefreshToken(body);
  }

  return Response.json(
    { error: "unsupported_grant_type" },
    { status: 400 }
  );
}

async function handleAuthorizationCode(body: FormData) {
  const code = body.get("code") as string;
  const clientId = body.get("client_id") as string;
  const redirectUri = body.get("redirect_uri") as string;
  const codeVerifier = body.get("code_verifier") as string;

  if (!code || !clientId || !codeVerifier) {
    return Response.json(
      { error: "invalid_request", error_description: "Missing required parameters" },
      { status: 400 }
    );
  }

  if (clientId !== getClientId()) {
    return Response.json({ error: "invalid_client" }, { status: 400 });
  }

  let payload;
  try {
    payload = await verifyJwt(code);
  } catch {
    return Response.json(
      { error: "invalid_grant", error_description: "Invalid or expired authorization code" },
      { status: 400 }
    );
  }

  if (payload.type !== "auth_code") {
    return Response.json(
      { error: "invalid_grant", error_description: "Invalid token type" },
      { status: 400 }
    );
  }

  // Verify client_id and redirect_uri match
  if (payload.client_id !== clientId) {
    return Response.json({ error: "invalid_client" }, { status: 400 });
  }

  if (payload.redirect_uri !== redirectUri) {
    return Response.json(
      { error: "invalid_grant", error_description: "redirect_uri mismatch" },
      { status: 400 }
    );
  }

  // PKCE: verify code_verifier against embedded code_challenge
  const computedChallenge = await sha256base64url(codeVerifier);
  if (computedChallenge !== payload.code_challenge) {
    return Response.json(
      { error: "invalid_grant", error_description: "PKCE verification failed" },
      { status: 400 }
    );
  }

  // Issue tokens
  const accessToken = await signJwt(
    {
      type: "access",
      sub: payload.sub,
      client_id: clientId,
      scope: "mcp:tools",
    },
    "accessToken"
  );

  const refreshToken = await signJwt(
    {
      type: "refresh",
      sub: payload.sub,
      client_id: clientId,
      scope: "mcp:tools",
      // When the owner last proved who they are by email. Carried through
      // every renewal so a session cannot be extended forever.
      auth_time:
        typeof payload.auth_time === "number"
          ? payload.auth_time
          : Math.floor(Date.now() / 1000),
    },
    "refreshToken"
  );

  return Response.json({
    access_token: accessToken,
    token_type: "bearer",
    expires_in: ACCESS_TOKEN_EXPIRY_SECONDS,
    refresh_token: refreshToken,
  });
}

async function handleRefreshToken(body: FormData) {
  const refreshTokenStr = body.get("refresh_token") as string;
  const clientId = body.get("client_id") as string;

  if (!refreshTokenStr) {
    return Response.json(
      { error: "invalid_request", error_description: "Missing refresh_token" },
      { status: 400 }
    );
  }

  let payload;
  try {
    payload = await verifyJwt(refreshTokenStr);
  } catch {
    console.warn("[oauth] refresh rejected: refresh token invalid or expired");
    return Response.json(
      { error: "invalid_grant", error_description: "Invalid or expired refresh token" },
      { status: 400 }
    );
  }

  if (payload.type !== "refresh") {
    return Response.json(
      { error: "invalid_grant", error_description: "Invalid token type" },
      { status: 400 }
    );
  }

  // Checked against current config, not just the caller's claim, so changing
  // OAUTH_CLIENT_ID or ALLOWED_EMAIL ends sessions issued under the old value.
  if (clientId !== getClientId() || payload.client_id !== clientId) {
    console.warn("[oauth] refresh rejected: client_id missing or mismatched");
    return Response.json({ error: "invalid_client" }, { status: 400 });
  }

  if (payload.sub !== getAllowedEmail()) {
    console.warn("[oauth] refresh rejected: token is for a different account");
    return Response.json(
      { error: "invalid_grant", error_description: "Invalid or expired refresh token" },
      { status: 400 }
    );
  }

  // Tokens issued before auth_time existed were never renewed, so their
  // issue time is the sign-in time.
  const authTime =
    typeof payload.auth_time === "number" ? payload.auth_time : payload.iat;
  const now = Math.floor(Date.now() / 1000);
  if (typeof authTime !== "number" || now - authTime > MAX_SESSION_SECONDS) {
    console.warn("[oauth] refresh rejected: session older than the maximum, email sign-in required");
    return Response.json(
      { error: "invalid_grant", error_description: "Session expired, sign in again" },
      { status: 400 }
    );
  }

  const accessToken = await signJwt(
    {
      type: "access",
      sub: payload.sub,
      client_id: payload.client_id,
      scope: "mcp:tools",
    },
    "accessToken"
  );

  // Sliding refresh: each use hands back a fresh refresh token, so a client
  // that is used at least once per refresh-token lifetime stays signed in,
  // up to MAX_SESSION_SECONDS after the last email sign-in.
  const refreshToken = await signJwt(
    {
      type: "refresh",
      sub: payload.sub,
      client_id: payload.client_id,
      scope: "mcp:tools",
      auth_time: authTime,
    },
    "refreshToken"
  );

  console.log(
    `[oauth] refresh ok: session signed in ${new Date(authTime * 1000).toISOString()}`
  );

  return Response.json({
    access_token: accessToken,
    token_type: "bearer",
    expires_in: ACCESS_TOKEN_EXPIRY_SECONDS,
    refresh_token: refreshToken,
  });
}
