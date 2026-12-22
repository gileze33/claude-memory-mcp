/**
 * Full-text search index backed by MiniSearch.
 *
 * Downloads the entire repo via tarball (one API call), builds an in-memory
 * index, and caches it keyed by commit SHA. Warm Vercel invocations reuse
 * the cached index until the SHA changes.
 */

import MiniSearch from "minisearch";
import { getCommitSha, downloadTarball } from "./github";

interface Doc {
  id: string;       // file path (unique key)
  path: string;
  content: string;
}

import { lastShaCheck, updateLastShaCheck } from "./search-cache";
export { invalidateSearchCache } from "./search-cache";

const SHA_CHECK_TTL_MS = 2_000; // Only check SHA once per 2s

let cachedSha: string | null = null;
let cachedIndex: MiniSearch<Doc> | null = null;
let cachedDocs: Map<string, string> | null = null;

function buildIndex(files: Map<string, string>): MiniSearch<Doc> {
  const index = new MiniSearch<Doc>({
    fields: ["path", "content"],
    storeFields: ["path"],
    searchOptions: {
      boost: { path: 2 },
      prefix: true,
      fuzzy: 0.2,
    },
  });

  const docs: Doc[] = [];
  for (const [path, content] of files) {
    docs.push({ id: path, path, content });
  }
  index.addAll(docs);
  return index;
}

async function ensureIndex(): Promise<{ index: MiniSearch<Doc>; docs: Map<string, string> }> {
  const now = Date.now();

  // If we have a cached index and checked SHA recently, reuse it
  if (cachedIndex && cachedDocs && (now - lastShaCheck) < SHA_CHECK_TTL_MS) {
    console.log("[search] Using cached index (SHA check TTL still valid)");
    return { index: cachedIndex, docs: cachedDocs };
  }

  console.log("[search] Checking latest commit SHA...");
  const sha = await getCommitSha();
  updateLastShaCheck(now);

  if (cachedIndex && cachedDocs && cachedSha === sha) {
    console.log(`[search] SHA unchanged (${sha.slice(0, 7)}), reusing cached index`);
    return { index: cachedIndex, docs: cachedDocs };
  }

  console.log(`[search] SHA changed (${cachedSha?.slice(0, 7) || "none"} -> ${sha.slice(0, 7)}), rebuilding index...`);
  const files = await downloadTarball();
  console.log(`[search] Downloaded tarball, ${files.size} files extracted`);
  const index = buildIndex(files);
  console.log(`[search] Index built with ${files.size} documents`);

  cachedSha = sha;
  cachedIndex = index;
  cachedDocs = files;

  return { index, docs: files };
}

/**
 * Search the vault using full-text search.
 * Returns matching file paths with a text fragment showing context around the match.
 */
export async function searchVault(
  query: string
): Promise<{ path: string; fragment: string }[]> {
  console.log(`[search] Searching for: "${query}"`);
  const { index, docs } = await ensureIndex();

  const results = index.search(query);
  console.log(`[search] Found ${results.length} results for "${query}"`);

  return results.slice(0, 20).map((result) => {
    const content = docs.get(result.id) || "";
    const fragment = extractFragment(content, query);
    return { path: result.id, fragment };
  });
}

/**
 * Extract a text fragment around the first occurrence of any query term.
 */
function extractFragment(content: string, query: string): string {
  const lower = content.toLowerCase();
  const terms = query.toLowerCase().split(/\s+/);

  let bestPos = -1;
  for (const term of terms) {
    const pos = lower.indexOf(term);
    if (pos !== -1) {
      bestPos = pos;
      break;
    }
  }

  if (bestPos === -1) {
    // Fuzzy match — no exact term found, return start of content
    return content.slice(0, 200).trim();
  }

  const start = Math.max(0, bestPos - 80);
  const end = Math.min(content.length, bestPos + 120);
  let fragment = content.slice(start, end).trim();

  if (start > 0) fragment = "…" + fragment;
  if (end < content.length) fragment = fragment + "…";

  return fragment;
}
