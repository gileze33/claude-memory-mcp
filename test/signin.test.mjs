import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  startApp,
  pkcePair,
  challengeTokenFrom,
  CLAUDE_CALLBACK,
  ISSUER,
} from "./helpers.mjs";

let app;
before(async () => (app = await startApp()));
after(() => app.stop());

const { verifier, challenge } = pkcePair();
let challengeToken;
let emailedCode;
let authCode;
let tokens;

test("redirect URIs outside the allowlist are refused and send no email", async () => {
  for (const redirect_uri of [
    "https://attacker.example/cb",
    "https://claude.ai.evil.example/api/mcp/auth_callback",
    "https://claude.ai/api/mcp/auth_callback?x=1",
    "http://localhost:1234/other",
    "http://localhost.evil.example:1/callback",
  ]) {
    const res = await fetch(app.authorizeUrl({ redirect_uri }));
    assert.equal(res.status, 400, redirect_uri);
  }
  assert.equal(app.mail.sent.length, 0);
});

test("unknown client ID is refused", async () => {
  const res = await fetch(app.authorizeUrl({ client_id: "someone-else" }));
  assert.equal(res.status, 400);
  assert.equal(app.mail.sent.length, 0);
});

test("the old clickable-link endpoint no longer exists", async () => {
  const res = await fetch(`${app.base}/oauth/callback?token=x`);
  assert.equal(res.status, 404);
});

test("discovery metadata ignores a spoofed forwarded host", async () => {
  const res = await fetch(`${app.base}/.well-known/oauth-authorization-server`, {
    headers: { "x-forwarded-host": "evil.example" },
  });
  assert.equal((await res.json()).issuer, ISSUER);
});

test("authorize emails a code and shows the entry page without revealing it", async () => {
  const res = await fetch(app.authorizeUrl({ code_challenge: challenge }));
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(app.mail.sent.length, 1);

  challengeToken = challengeTokenFrom(html);
  emailedCode = app.mail.lastCode();
  const bare = emailedCode.replace("-", "");
  assert.ok(!html.includes(emailedCode) && !html.includes(bare));
  const payload = Buffer.from(challengeToken.split(".")[1], "base64url").toString();
  assert.ok(!payload.includes(bare), "challenge token must not contain the code");
});

test("a wrong code is rejected", async () => {
  const res = await app.verify(challengeToken, "AAAA-AAAA");
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("location"), null);
});

test("sign-in cannot be completed with a GET", async () => {
  const res = await fetch(
    `${app.base}/oauth/verify?token=${challengeToken}&code=${emailedCode}`,
    { redirect: "manual" }
  );
  assert.equal(res.status, 405);
});

test("the right code redirects to the allowlisted callback with an auth code", async () => {
  const res = await app.verify(challengeToken, emailedCode.toLowerCase().replace("-", " "));
  assert.equal(res.status, 303);
  const location = new URL(res.headers.get("location"));
  assert.equal(location.origin + location.pathname, CLAUDE_CALLBACK);
  assert.equal(location.searchParams.get("state"), "state-1");
  authCode = location.searchParams.get("code");
  assert.ok(authCode);
});

test("token exchange enforces PKCE", async () => {
  const exchange = (code_verifier) =>
    app.token({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier,
    });
  assert.equal((await exchange("wrong-verifier")).status, 400);

  const res = await exchange(verifier);
  assert.equal(res.status, 200);
  tokens = await res.json();
  assert.ok(tokens.access_token && tokens.refresh_token);
});

test("the issued access token is accepted by the MCP endpoint", async () => {
  assert.equal((await app.initialize(tokens.access_token)).status, 200);
});

test("a sign-in challenge token is not an access token", async () => {
  assert.equal((await app.initialize(challengeToken)).status, 401);
});

test("loopback callback is allowed, and a challenge locks after 5 wrong codes", async () => {
  const res = await fetch(app.authorizeUrl({ redirect_uri: "http://localhost:53124/callback" }));
  assert.equal(res.status, 200);
  const token = challengeTokenFrom(await res.text());
  const code = app.mail.lastCode();
  for (let i = 0; i < 5; i++) await app.verify(token, "BBBB-BBBB");
  assert.equal((await app.verify(token, code)).status, 429);
});

test("sign-in emails are capped", async () => {
  assert.equal((await fetch(app.authorizeUrl())).status, 200);
  assert.equal(app.mail.sent.length, 3);
  assert.equal((await fetch(app.authorizeUrl())).status, 429);
  assert.equal(app.mail.sent.length, 3);
});
