import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  startApp,
  pkcePair,
  decodeJwt,
  now,
  DAY,
  ISSUER,
  CLAUDE_CALLBACK,
} from "./helpers.mjs";

let app;
before(async () => (app = await startApp()));
after(() => app.stop());

const OTHER = "https://other.example.test";
const refreshToken = (claims, issuedAt = now()) =>
  app.mint({ type: "refresh", ...claims }, { iat: issuedAt, exp: issuedAt + 30 * DAY });

test("refresh returns a new 30-day refresh token that keeps the sign-in time", async () => {
  const signedInAt = now() - 60 * DAY;
  const first = await app.refresh(await refreshToken({ auth_time: signedInAt }, now() - 5 * DAY));
  assert.equal(first.status, 200);
  const renewed = decodeJwt(first.body.refresh_token);
  assert.equal(renewed.auth_time, signedInAt);
  assert.ok(Math.abs(renewed.exp - (now() + 30 * DAY)) < 60);

  const second = await app.refresh(first.body.refresh_token);
  assert.equal(second.status, 200);
  assert.equal(decodeJwt(second.body.refresh_token).auth_time, signedInAt);
  assert.equal((await app.initialize(second.body.access_token)).status, 200);
});

test("the session cap is 90 days from sign-in", async () => {
  const under = await app.refresh(await refreshToken({ auth_time: now() - 89 * DAY }, now() - DAY));
  assert.equal(under.status, 200);

  const over = await app.refresh(await refreshToken({ auth_time: now() - 91 * DAY }, now() - DAY));
  assert.equal(over.status, 400);
  assert.equal(over.body.error, "invalid_grant");
});

test("a refresh token without a sign-in time falls back to its issue time", async () => {
  const issuedAt = now() - 20 * DAY;
  const res = await app.refresh(await refreshToken({}, issuedAt));
  assert.equal(res.status, 200);
  assert.equal(decodeJwt(res.body.refresh_token).auth_time, issuedAt);
});

test("an expired refresh token is rejected", async () => {
  const res = await app.refresh(await refreshToken({ auth_time: now() - 10 * DAY }, now() - 31 * DAY));
  assert.equal(res.status, 400);
});

test("token types are not interchangeable", async () => {
  const access = await app.mint({ type: "access" });
  assert.equal((await app.refresh(access)).status, 400);
  assert.equal((await app.initialize(await refreshToken({ auth_time: now() }))).status, 401);
});

test("tokens issued under a previous client ID are rejected", async () => {
  assert.equal((await app.initialize(await app.mint({ type: "access" }))).status, 200);
  assert.equal(
    (await app.initialize(await app.mint({ type: "access", client_id: "old-client" }))).status,
    401
  );
  const old = await refreshToken({ client_id: "old-client", auth_time: now() });
  assert.equal((await app.refresh(old, "old-client")).status, 400);
});

test("tokens for a different email are rejected", async () => {
  const sub = "previous@example.test";
  assert.equal((await app.initialize(await app.mint({ type: "access", sub }))).status, 401);
  assert.equal((await app.refresh(await refreshToken({ sub, auth_time: now() }))).status, 400);
});

test("issuer and audience must both match this server", async () => {
  const access = (iss, aud) => app.mint({ type: "access" }, { iss, aud });
  assert.equal((await app.initialize(await access(ISSUER, ISSUER))).status, 200);
  assert.equal((await app.initialize(await access(null, null))).status, 401);
  assert.equal((await app.initialize(await access(OTHER, OTHER))).status, 401);
  assert.equal((await app.initialize(await access(ISSUER, OTHER))).status, 401);
  assert.equal((await app.initialize(await access(OTHER, ISSUER))).status, 401);

  const refresh = (iss, aud) =>
    app.mint({ type: "refresh", auth_time: now() }, { iss, aud, exp: now() + 30 * DAY });
  assert.equal((await app.refresh(await refresh(OTHER, OTHER))).status, 400);
  assert.equal((await app.refresh(await refresh(null, null))).status, 400);
});

test("the session start comes from email verification, not code exchange", async () => {
  const { verifier, challenge } = pkcePair();
  const verifiedAt = now() - 40;
  const code = await app.mint(
    {
      type: "auth_code",
      redirect_uri: CLAUDE_CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      auth_time: verifiedAt,
    },
    { exp: now() + 60 }
  );
  const res = await app.token({
    grant_type: "authorization_code",
    code,
    redirect_uri: CLAUDE_CALLBACK,
    code_verifier: verifier,
  });
  assert.equal(res.status, 200);
  assert.equal(decodeJwt((await res.json()).refresh_token).auth_time, verifiedAt);
});

test("a non-form token request gets a 400", async () => {
  const res = await fetch(`${app.base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"grant_type":"refresh_token"}',
  });
  assert.equal(res.status, 400);
});

test("the 401 metadata link ignores a spoofed forwarded host", async () => {
  const res = await app.initialize("garbage", { "x-forwarded-host": "evil.example" });
  assert.equal(res.status, 401);
  const header = res.headers.get("www-authenticate");
  assert.ok(header.includes(`${ISSUER}/`), header);
  assert.ok(!header.includes("evil"), header);
});
