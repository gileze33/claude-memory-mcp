// Shared test harness: runs the built app against local stand-ins for the
// email API and the GitHub API, so no test touches a real service.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SignJWT, decodeJwt } from "jose";

export { decodeJwt };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const ISSUER = "https://memory.example.test";
export const EMAIL = "owner@example.test";
export const CLIENT_ID = "test-client";
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const DAY = 86400;
export const now = () => Math.floor(Date.now() / 1000);

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` })
    );
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
}

async function freePort() {
  const { server } = await listen(() => {});
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Stand-in for the Resend API: records every email it is asked to send. */
async function startMailServer() {
  const sent = [];
  const { server, url } = await listen(async (req, res) => {
    sent.push(JSON.parse((await readBody(req)) || "{}"));
    res.setHeader("content-type", "application/json");
    res.end('{"id":"test"}');
  });
  return {
    server,
    url,
    sent,
    lastCode() {
      return sent.at(-1).html.match(/[A-Z0-9]{4}-[A-Z0-9]{4}/)[0];
    },
  };
}

/** Stand-in for the GitHub API: one known file, everything else 404. */
async function startGitHubServer() {
  const requests = [];
  const { server, url } = await listen(async (req, res) => {
    await readBody(req);
    requests.push({ method: req.method, url: req.url });
    res.setHeader("content-type", "application/json");
    const path = req.url.split("?")[0];
    if (path === "/repos/owner/vault/contents/memory/notes.md" && req.method === "GET") {
      res.end(
        JSON.stringify({ content: Buffer.from("hello").toString("base64"), sha: "abc" })
      );
    } else if (path === "/repos/owner/vault/contents" && req.method === "GET") {
      res.end(
        JSON.stringify([{ name: "memory", type: "dir", path: "memory", size: 0 }])
      );
    } else if (req.method === "PUT") {
      res.end("{}");
    } else {
      res.statusCode = 404;
      res.end('{"message":"Not Found"}');
    }
  });
  return { server, url, requests };
}

/**
 * Start the built app (`next build` must have run) with test configuration.
 * `env` overrides or, with an undefined value, removes a variable.
 */
export async function startApp(env = {}) {
  const mail = await startMailServer();
  const github = await startGitHubServer();
  const port = await freePort();
  const secret = randomBytes(32).toString("hex");

  const fullEnv = {
    ...process.env,
    NODE_ENV: "production",
    BASE_URL: ISSUER,
    ALLOWED_EMAIL: EMAIL,
    OAUTH_CLIENT_ID: CLIENT_ID,
    JWT_SECRET: secret,
    RESEND_API_KEY: "re_test",
    RESEND_BASE_URL: mail.url,
    GITHUB_API_URL: github.url,
    GITHUB_TOKEN: "test-token",
    GITHUB_REPO: "owner/vault",
    GITHUB_BRANCH: "main",
    ...env,
  };
  for (const [key, value] of Object.entries(fullEnv)) {
    if (value === undefined) delete fullEnv[key];
  }

  const child = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "-p", String(port)],
    { cwd: ROOT, env: fullEnv, stdio: ["ignore", "pipe", "pipe"] }
  );
  let logs = "";
  child.stdout.on("data", (d) => (logs += d));
  child.stderr.on("data", (d) => (logs += d));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await fetch(`${base}/__ready`);
      break;
    } catch {
      if (child.exitCode !== null || Date.now() > deadline) {
        child.kill();
        throw new Error(`App did not start:\n${logs}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  const key = new TextEncoder().encode(fullEnv.JWT_SECRET ?? secret);

  return {
    base,
    mail,
    github,
    logs: () => logs,

    async stop() {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      mail.server.close();
      github.server.close();
    },

    /** Sign a token the way the server would, with overridable claims. */
    mint(claims = {}, { iat = now(), exp = iat + 3600, iss = ISSUER, aud = ISSUER } = {}) {
      const jwt = new SignJWT({
        sub: EMAIL,
        client_id: CLIENT_ID,
        scope: "mcp:tools",
        ...claims,
      })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuedAt(iat)
        .setExpirationTime(exp);
      if (iss) jwt.setIssuer(iss);
      if (aud) jwt.setAudience(aud);
      return jwt.sign(key);
    },

    authorizeUrl(params = {}) {
      const query = new URLSearchParams({
        response_type: "code",
        client_id: CLIENT_ID,
        redirect_uri: CLAUDE_CALLBACK,
        code_challenge: "x",
        code_challenge_method: "S256",
        state: "state-1",
        ...params,
      });
      return `${base}/oauth/authorize?${query}`;
    },

    verify(token, code) {
      return fetch(`${base}/oauth/verify`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ token, code }),
      });
    },

    token(params) {
      return fetch(`${base}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
      });
    },

    async refresh(refreshToken, clientId = CLIENT_ID) {
      const res = await this.token({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      });
      return { status: res.status, body: await res.json() };
    },

    /** Send one MCP request with a bearer token. */
    mcp(bearer, body, headers = {}) {
      return fetch(`${base}/api/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    },

    initialize(bearer, headers) {
      return this.mcp(
        bearer,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        },
        headers
      );
    },

    async callTool(bearer, name, args) {
      const res = await this.mcp(bearer, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      return res.text();
    },
  };
}

export function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function challengeTokenFrom(html) {
  return html.match(/name="token" value="([^"]+)"/)[1];
}
