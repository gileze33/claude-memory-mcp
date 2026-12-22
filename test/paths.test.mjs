import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApp } from "./helpers.mjs";

let app;
let access;
before(async () => {
  app = await startApp();
  access = await app.mint({ type: "access" });
});
after(() => app.stop());

const BAD_PATHS = [
  "../../../../user/repos",
  "memory/../../../user",
  "/etc/passwd",
  "memory//x.md",
  "./x.md",
  "a/./b",
  ".git/config",
  "a\\..\\b",
  "x\u0000.md",
  "",
];

test("unsafe paths are rejected by every file tool before any GitHub request", async () => {
  for (const path of BAD_PATHS) {
    for (const tool of ["read_file", "write_file", "update_file", "delete_file"]) {
      const out = await app.callTool(access, tool, { path, content: "x", append: "x" });
      assert.ok(out.includes("Invalid path"), `${tool} ${JSON.stringify(path)}: ${out}`);
    }
  }
  assert.ok((await app.callTool(access, "list_files", { path: "../.." })).includes("Invalid path"));
  assert.ok(
    (await app.callTool(access, "read_multiple", { paths: ["../../../../user"] })).includes(
      "Invalid path"
    )
  );
  assert.deepEqual(app.github.requests, []);
});

test("a normal path reads the file", async () => {
  const out = await app.callTool(access, "read_file", { path: "memory/notes.md" });
  assert.ok(out.includes("hello"), out);
});

test("special characters are encoded, not interpreted", async () => {
  const cases = {
    "trips/what?.md": "/repos/owner/vault/contents/trips/what%3F.md?ref=main",
    "a b/c#d.md": "/repos/owner/vault/contents/a%20b/c%23d.md?ref=main",
    "memory/100%.md": "/repos/owner/vault/contents/memory/100%25.md?ref=main",
    "memory/%2e%2e/x.md": "/repos/owner/vault/contents/memory/%252e%252e/x.md?ref=main",
  };
  for (const [path, expected] of Object.entries(cases)) {
    app.github.requests.length = 0;
    await app.callTool(access, "read_file", { path });
    assert.deepEqual(app.github.requests, [{ method: "GET", url: expected }], path);
  }
});

test("writes go to the validated path only", async () => {
  app.github.requests.length = 0;
  const out = await app.callTool(access, "write_file", { path: "memory/new.md", content: "x" });
  assert.ok(out.includes("Written"), out);
  assert.deepEqual(
    app.github.requests.map((r) => `${r.method} ${r.url}`),
    [
      "GET /repos/owner/vault/contents/memory/new.md?ref=main",
      "PUT /repos/owner/vault/contents/memory/new.md",
    ]
  );
});

test("the root directory can be listed", async () => {
  const out = await app.callTool(access, "list_files", {});
  assert.ok(out.includes("memory"), out);
});

test("tools require a valid token", async () => {
  const res = await app.mcp("garbage", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(res.status, 401);
});
