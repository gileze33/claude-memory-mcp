import {
  verifyJwt,
  signJwt,
  isAllowedRedirectUri,
  loginCodeMatches,
  normalizeLoginCode,
  getAllowedEmail,
} from "@/lib/oauth";
import { codeEntryPage, messagePage } from "@/lib/login-page";
import { allow } from "@/lib/rate-limit";

const MAX_ATTEMPTS_PER_CHALLENGE = 5;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

const EXPIRED = () =>
  messagePage(
    "Sign-in expired",
    "This sign-in request is invalid or has expired. Start again from Claude.",
    400
  );

/**
 * Second half of sign-in: the browser that started the flow posts back its
 * challenge together with the code from the owner's inbox. Only then is an
 * authorization code issued. A plain GET (a clicked or pre-fetched link)
 * can never get here.
 */
export async function POST(request: Request) {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return EXPIRED();
  }

  const token = form.get("token");
  const submitted = form.get("code");
  if (typeof token !== "string" || typeof submitted !== "string") {
    return EXPIRED();
  }

  let payload;
  try {
    payload = await verifyJwt(token);
  } catch {
    return EXPIRED();
  }

  const {
    type,
    jti,
    code_hash: codeHash,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
    state,
  } = payload;

  if (
    type !== "login_challenge" ||
    typeof jti !== "string" ||
    typeof codeHash !== "string" ||
    typeof redirectUri !== "string" ||
    typeof state !== "string" ||
    !isAllowedRedirectUri(redirectUri)
  ) {
    return EXPIRED();
  }

  if (!allow(`verify:${jti}`, MAX_ATTEMPTS_PER_CHALLENGE, ATTEMPT_WINDOW_MS)) {
    return messagePage(
      "Too many attempts",
      "Too many incorrect codes for this sign-in request. Start again from Claude to get a new code.",
      429
    );
  }

  if (!loginCodeMatches(jti, normalizeLoginCode(submitted), codeHash)) {
    return codeEntryPage(token, "That code is not right. Check the email and try again.");
  }

  const authCode = await signJwt(
    {
      type: "auth_code",
      sub: getAllowedEmail(),
      // The moment the owner proved who they are; the session cap counts from here.
      auth_time: Math.floor(Date.now() / 1000),
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
    },
    "authCode"
  );

  const target = new URL(redirectUri);
  target.searchParams.set("code", authCode);
  target.searchParams.set("state", state);

  return new Response(null, {
    status: 303,
    headers: {
      Location: target.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}
