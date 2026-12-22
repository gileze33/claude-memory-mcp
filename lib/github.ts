/**
 * GitHub API helpers for reading/writing files in a repository.
 * Used as the storage backend for the memory MCP server.
 */

import { invalidateSearchCache } from "./search-cache";
import tar from "tar-stream";
import { createGunzip } from "zlib";
import { Readable } from "stream";

// Overridable for GitHub Enterprise Server and for tests.
const GITHUB_API = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");

/** Directories to exclude from search and tree listings */
const EXCLUDED_PREFIXES = [".obsidian/"];

function headers() {
  return {
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "claude-memory-mcp",
    "Content-Type": "application/json",
  };
}

function repoBase() {
  return `${GITHUB_API}/repos/${process.env.GITHUB_REPO}`;
}

function branch() {
  return encodeURIComponent(process.env.GITHUB_BRANCH || "main");
}

export class InvalidPathError extends Error {}

/**
 * Turn a caller-supplied vault path into a safe URL path.
 *
 * Paths are interpolated into GitHub API URLs that carry our token, and URL
 * parsing resolves "..", so an unchecked path could address any other API
 * endpoint. Every segment is validated and percent-encoded, which also keeps
 * "?" and "#" from being read as a query string or fragment.
 */
function safePath(input: string, { allowRoot = false } = {}): string {
  if (typeof input !== "string" || input.length > 1024) {
    throw new InvalidPathError("Invalid path");
  }
  const trimmed = input.replace(/\/+$/, "");
  if (trimmed === "") {
    if (allowRoot) return "";
    throw new InvalidPathError("Invalid path: a file path is required");
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment === ".git" ||
      /[\u0000-\u001f\u007f\\]/.test(segment)
    ) {
      throw new InvalidPathError(
        `Invalid path: "${input}". Use a relative path inside the vault, e.g. "memory/notes.md"`
      );
    }
  }
  return segments.map(encodeURIComponent).join("/");
}

// --- Read a file ---

export async function getFile(
  filePath: string
): Promise<{ content: string; sha: string } | null> {
  const res = await fetch(
    `${repoBase()}/contents/${safePath(filePath)}?ref=${branch()}`,
    { headers: headers() }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET error ${res.status}: ${await res.text()}`);

  const data = (await res.json()) as { content: string; sha: string };
  // A directory comes back as an array; it is not a readable file
  if (Array.isArray(data) || typeof data.content !== "string") return null;
  // GitHub returns base64-encoded content
  const content = Buffer.from(data.content, "base64").toString("utf-8");
  return { content, sha: data.sha };
}

// --- Write / update a file ---

export async function putFile(
  filePath: string,
  content: string,
  message: string,
  sha?: string
): Promise<void> {
  const body: Record<string, string> = {
    message,
    content: Buffer.from(content, "utf-8").toString("base64"),
    branch: process.env.GITHUB_BRANCH || "main",
  };
  if (sha) body.sha = sha;

  const res = await fetch(`${repoBase()}/contents/${safePath(filePath)}`, {
    method: "PUT",
    headers: headers(),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`GitHub PUT error ${res.status}: ${await res.text()}`);
  invalidateSearchCache();
}

// --- Delete a file ---

export async function deleteFile(
  filePath: string
): Promise<boolean> {
  const file = await getFile(filePath);
  if (!file) return false;

  const res = await fetch(`${repoBase()}/contents/${safePath(filePath)}`, {
    method: "DELETE",
    headers: headers(),
    body: JSON.stringify({
      message: `delete: ${filePath}`,
      sha: file.sha,
      branch: process.env.GITHUB_BRANCH || "main",
    }),
  });
  if (res.ok) invalidateSearchCache();
  return res.ok;
}

// --- List directory contents ---

export async function listDirectory(
  dirPath: string
): Promise<{ name: string; type: "file" | "directory"; path: string; size?: number }[]> {
  const safeDir = safePath(dirPath, { allowRoot: true });
  const pathSegment = safeDir ? `/${safeDir}` : "";
  const res = await fetch(
    `${repoBase()}/contents${pathSegment}?ref=${branch()}`,
    { headers: headers() }
  );
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`GitHub LIST error ${res.status}: ${await res.text()}`);

  const data = (await res.json()) as {
    name: string;
    type: string;
    path: string;
    size: number;
  }[];
  // A file path returns a single object rather than a listing
  if (!Array.isArray(data)) return [];

  return data.map((item) => ({
    name: item.name,
    type: item.type === "dir" ? "directory" as const : "file" as const,
    path: item.path,
    size: item.size,
  }));
}

// --- Get latest commit SHA for the branch ---

export async function getCommitSha(): Promise<string> {
  const res = await fetch(
    `${repoBase()}/commits/${branch()}`,
    {
      headers: {
        ...headers(),
        // Request minimal payload — we only need the SHA
        Accept: "application/vnd.github.sha",
      },
    }
  );
  if (!res.ok) throw new Error(`GitHub COMMIT error ${res.status}: ${await res.text()}`);
  return res.text();
}

// --- Download repo tarball and extract file contents ---

export async function downloadTarball(): Promise<Map<string, string>> {
  console.log(`[github] Downloading tarball for ${branch()}...`);
  const res = await fetch(
    `${repoBase()}/tarball/${branch()}`,
    {
      headers: headers(),
      redirect: "follow",
    }
  );
  if (!res.ok) {
    const errorText = await res.text();
    console.error(`[github] Tarball download failed: ${res.status} ${errorText}`);
    throw new Error(`GitHub TARBALL error ${res.status}: ${errorText}`);
  }

  const arrayBuf = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);

  const files = new Map<string, string>();
  const extract = tar.extract();
  const gunzip = createGunzip();

  return new Promise((resolve, reject) => {
    extract.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      // Tarball paths are prefixed with "{owner}-{repo}-{sha}/", strip it
      const path = header.name.replace(/^[^/]+\//, "");

      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        if (header.type === "file" && path && !EXCLUDED_PREFIXES.some(p => path.startsWith(p))) {
          const content = Buffer.concat(chunks).toString("utf-8");
          files.set(path, content);
        }
        next();
      });
      stream.resume();
    });

    extract.on("finish", () => resolve(files));
    extract.on("error", reject);
    gunzip.on("error", reject);

    Readable.from(buffer).pipe(gunzip).pipe(extract);
  });
}

// --- Get full directory tree (recursive) ---

export async function getTree(): Promise<{ path: string; type: string; size?: number }[]> {
  const res = await fetch(
    `${repoBase()}/git/trees/${branch()}?recursive=1`,
    { headers: headers() }
  );
  if (!res.ok) throw new Error(`GitHub TREE error ${res.status}: ${await res.text()}`);

  const data = (await res.json()) as {
    tree: { path: string; type: string; size?: number }[];
  };

  return data.tree
    .filter((item) => item.type === "blob" && !EXCLUDED_PREFIXES.some(p => item.path.startsWith(p)))
    .map((item) => ({
      path: item.path,
      type: "file",
      size: item.size,
    }));
}
