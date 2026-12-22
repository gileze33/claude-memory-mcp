import { test } from "node:test";
import assert from "node:assert/strict";
import { startApp, ISSUER } from "./helpers.mjs";

// Misconfiguration must lock the server, never open it.

test("without ALLOWED_EMAIL nobody can sign in and no email is sent", async (t) => {
  const app = await startApp({ ALLOWED_EMAIL: undefined });
  t.after(() => app.stop());
  assert.equal((await fetch(app.authorizeUrl())).status, 500);
  assert.equal(app.mail.sent.length, 0);
  assert.equal((await app.initialize(await app.mint({ type: "access" }))).status, 401);
});

test("a JWT_SECRET shorter than 32 characters is refused", async (t) => {
  const app = await startApp({ JWT_SECRET: "short-secret" });
  t.after(() => app.stop());
  assert.equal((await fetch(app.authorizeUrl())).status, 500);
  assert.equal(app.mail.sent.length, 0);
  // Even a token correctly signed with the weak secret is not accepted.
  assert.equal((await app.initialize(await app.mint({ type: "access" }))).status, 401);
});

test("ALLOWED_REDIRECT_URIS replaces the default allowlist", async (t) => {
  const custom = "https://client.example.test/oauth/callback";
  const app = await startApp({
    ALLOWED_REDIRECT_URIS: custom,
    ALLOW_LOOPBACK_REDIRECT: "false",
  });
  t.after(() => app.stop());
  assert.equal(
    (await fetch(app.authorizeUrl({ redirect_uri: "https://claude.ai/api/mcp/auth_callback" }))).status,
    400
  );
  assert.equal(
    (await fetch(app.authorizeUrl({ redirect_uri: "http://localhost:5000/callback" }))).status,
    400
  );
  assert.equal((await fetch(app.authorizeUrl({ redirect_uri: custom }))).status, 200);
});

test("the base URL falls back to Vercel's production domain", async (t) => {
  const app = await startApp({
    BASE_URL: undefined,
    VERCEL_PROJECT_PRODUCTION_URL: "memory.example.test",
  });
  t.after(() => app.stop());
  const res = await fetch(`${app.base}/.well-known/oauth-protected-resource`);
  assert.equal((await res.json()).resource, `${ISSUER}/api/mcp`);
});
