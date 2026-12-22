import { randomUUID } from "crypto";
import { Resend } from "resend";
import {
  signJwt,
  generateLoginCode,
  formatLoginCode,
  hashLoginCode,
  isAllowedRedirectUri,
  getAllowedEmail,
  getClientId,
} from "@/lib/oauth";
import { codeEntryPage, messagePage } from "@/lib/login-page";
import { allow } from "@/lib/rate-limit";

// Anyone on the internet can reach this endpoint, and each successful call
// emails the vault owner, so cap how many emails can go out.
const EMAIL_LIMIT = 3;
const EMAIL_WINDOW_MS = 5 * 60 * 1000;

export async function GET(request: Request) {
  const url = new URL(request.url);
  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  const codeChallenge = url.searchParams.get("code_challenge");
  const codeChallengeMethod = url.searchParams.get("code_challenge_method");
  const state = url.searchParams.get("state");
  const responseType = url.searchParams.get("response_type");

  if (responseType !== "code") {
    return Response.json(
      { error: "unsupported_response_type" },
      { status: 400 }
    );
  }

  if (clientId !== getClientId()) {
    return Response.json({ error: "invalid_client" }, { status: 400 });
  }

  if (!redirectUri || !codeChallenge || !state) {
    return Response.json(
      { error: "invalid_request", error_description: "Missing required parameters" },
      { status: 400 }
    );
  }

  // Checked before anything is emailed or signed: the auth code is only ever
  // delivered to a known Claude callback, never to a caller-chosen URL.
  if (!isAllowedRedirectUri(redirectUri)) {
    return Response.json(
      { error: "invalid_request", error_description: "redirect_uri is not allowed" },
      { status: 400 }
    );
  }

  if (codeChallengeMethod !== "S256") {
    return Response.json(
      { error: "invalid_request", error_description: "Only S256 code_challenge_method is supported" },
      { status: 400 }
    );
  }

  if (!allow("login-email", EMAIL_LIMIT, EMAIL_WINDOW_MS)) {
    return messagePage(
      "Too many sign-in attempts",
      "Several sign-in codes were requested recently. Wait a few minutes, then start again from Claude.",
      429
    );
  }

  // The code goes to the owner's inbox; the challenge (OAuth context plus a
  // keyed hash of the code) stays in this browser. Completing sign-in needs
  // both, so an emailed code is useless to whoever did not start this flow
  // here, and a flow started by someone else cannot be completed by a click.
  const challengeId = randomUUID();
  const code = generateLoginCode();

  const challengeToken = await signJwt(
    {
      type: "login_challenge",
      jti: challengeId,
      code_hash: hashLoginCode(challengeId, code),
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      state,
    },
    "loginChallenge"
  );

  const resend = new Resend(process.env.RESEND_API_KEY);
  const { error } = await resend.emails.send({
    from: "Claude Memory <noreply@resend.dev>",
    to: getAllowedEmail(),
    subject: "Your Claude Memory sign-in code",
    html: `
      <p>Your sign-in code is:</p>
      <p style="font-size:24px;font-weight:bold;letter-spacing:2px">${formatLoginCode(code)}</p>
      <p>Enter it on the sign-in page you just opened from Claude. It expires in 10 minutes.</p>
      <p>If you did not just start connecting Claude to your memory vault, ignore this email.
      Never share this code or enter it anywhere else: nobody will ever ask you for it.</p>
    `,
  });

  if (error) {
    console.error("[oauth] Failed to send sign-in code:", error);
    return messagePage(
      "Could not send sign-in code",
      "The sign-in email could not be sent. Try again from Claude in a minute.",
      502
    );
  }

  return codeEntryPage(challengeToken);
}
