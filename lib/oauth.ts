import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { createHmac, randomInt, timingSafeEqual } from "crypto";

/**
 * The one person allowed to sign in. Sign-in codes are emailed here.
 * Required: without it nobody can sign in and every token is rejected.
 */
export function getAllowedEmail(): string {
  const email = process.env.ALLOWED_EMAIL?.trim().toLowerCase();
  if (!email) throw new Error("ALLOWED_EMAIL is not set");
  return email;
}

/** OAuth client ID to enter when adding the connector in Claude. Not a secret. */
export function getClientId(): string {
  return process.env.OAUTH_CLIENT_ID?.trim() || "claude-memory";
}

const EXPIRY = {
  loginChallenge: "10m",
  authCode: "1m",
  accessToken: "1h",
  refreshToken: "30d",
} as const;

export const ACCESS_TOKEN_EXPIRY_SECONDS = 3600;

const MIN_SECRET_LENGTH = 32;

function getSecretString() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not set");
  // Signed tokens are handed to anonymous callers of /oauth/authorize, so a
  // guessable secret could be cracked offline and used to forge any token.
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET is too short: use at least ${MIN_SECRET_LENGTH} random characters, e.g. openssl rand -hex 32`
    );
  }
  return secret;
}

function getSecret() {
  return new TextEncoder().encode(getSecretString());
}

/**
 * Public base URL of this server.
 *
 * Never derived from request headers in production: a spoofed Host /
 * X-Forwarded-Host must not be able to change the URLs we advertise.
 * BASE_URL wins if set; otherwise Vercel's production domain is used.
 */
export function getBaseUrl(request?: Request): string {
  const explicit = process.env.BASE_URL;
  if (explicit) return explicit.replace(/\/+$/, "");

  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (vercel) return `https://${vercel}`;

  if (process.env.NODE_ENV !== "production" && request) {
    return new URL(request.url).origin;
  }

  throw new Error(
    "Base URL unknown: set BASE_URL (or deploy on Vercel with system env vars exposed)"
  );
}

// --- redirect_uri allowlist ---

/** Where Claude's hosted clients (web, desktop, mobile) receive the auth code. */
const DEFAULT_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Exact-match allowlist, overridable with ALLOWED_REDIRECT_URIS (comma
 * separated). Loopback http://localhost:<any port>/callback is also accepted
 * for native clients such as Claude Code, which pick a random port (RFC 8252).
 */
export function isAllowedRedirectUri(redirectUri: string): boolean {
  const configured = process.env.ALLOWED_REDIRECT_URIS;
  const allowed = configured
    ? configured.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_REDIRECT_URIS;
  if (allowed.includes(redirectUri)) return true;

  if (process.env.ALLOW_LOOPBACK_REDIRECT === "false") return false;
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.pathname === "/callback" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

// --- emailed sign-in code ---

// No 0/O/1/I/L/U: unambiguous when read off a phone and typed elsewhere.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const CODE_LENGTH = 8;

/** ~39 bits: long enough that guessing is hopeless even with no attempt counter. */
export function generateLoginCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

export function formatLoginCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function normalizeLoginCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Keyed hash of the code, bound to one login challenge. It travels inside the
 * (readable) challenge JWT, so it must not be computable without the secret.
 */
export function hashLoginCode(challengeId: string, code: string): string {
  return createHmac("sha256", getSecretString())
    .update(`login-code:${challengeId}:${code}`)
    .digest("base64url");
}

export function loginCodeMatches(
  challengeId: string,
  code: string,
  expectedHash: string
): boolean {
  const actual = Buffer.from(hashLoginCode(challengeId, code));
  const expected = Buffer.from(expectedHash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// --- JWT helpers ---

/**
 * Every token is stamped with, and only accepted for, this server's own base
 * URL. A token minted by another deployment is rejected even if that
 * deployment happens to share the same JWT_SECRET and ALLOWED_EMAIL.
 */
function getTokenIssuer(): string {
  try {
    return getBaseUrl();
  } catch (error) {
    if (process.env.NODE_ENV !== "production") return "http://localhost";
    throw error;
  }
}

export async function signJwt(
  payload: JWTPayload,
  expiresIn: keyof typeof EXPIRY
): Promise<string> {
  const issuer = getTokenIssuer();
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer)
    .setAudience(issuer)
    .setIssuedAt()
    .setExpirationTime(EXPIRY[expiresIn])
    .sign(getSecret());
}

export async function verifyJwt(token: string): Promise<JWTPayload> {
  const issuer = getTokenIssuer();
  const { payload } = await jwtVerify(token, getSecret(), {
    algorithms: ["HS256"],
    issuer,
    audience: issuer,
  });
  return payload;
}
