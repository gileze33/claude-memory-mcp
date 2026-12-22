import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { z } from "zod";
import {
  getFile,
  putFile,
  deleteFile,
  listDirectory,
  getTree,
} from "@/lib/github";
import { searchVault } from "@/lib/search";
import { verifyJwt, getAllowedEmail, getClientId, getBaseUrl } from "@/lib/oauth";

const handler = createMcpHandler(
  (server) => {
    // --- read_file ---
    server.registerTool(
      "read_file",
      {
        title: "Read File",
        description:
          "Read the contents of a file from the memory vault. Returns the full markdown/text content.",
        inputSchema: {
          path: z
            .string()
            .describe(
              "File path relative to repo root, e.g. 'memory/context.md' or 'trips/japan/itinerary.md'"
            ),
        },
      },
      async ({ path }) => {
        const file = await getFile(path);
        if (!file) {
          return {
            content: [{ type: "text" as const, text: `File not found: ${path}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text" as const, text: file.content }],
        };
      }
    );

    // --- write_file ---
    server.registerTool(
      "write_file",
      {
        title: "Write File",
        description:
          "Create or overwrite a file in the memory vault. Use for saving notes, trip plans, context, or any markdown content.",
        inputSchema: {
          path: z.string().describe("File path relative to repo root"),
          content: z.string().describe("Full file content to write"),
          message: z
            .string()
            .optional()
            .describe("Commit message (auto-generated if omitted)"),
        },
      },
      async ({ path, content, message }) => {
        const existing = await getFile(path);
        const commitMsg =
          message || (existing ? `update: ${path}` : `create: ${path}`);
        await putFile(path, content, commitMsg, existing?.sha);
        return {
          content: [{ type: "text" as const, text: `✓ Written: ${path}` }],
        };
      }
    );

    // --- update_file ---
    server.registerTool(
      "update_file",
      {
        title: "Update File",
        description:
          "Read a file, apply changes, and write it back. Useful for appending, prepending, or find-and-replace without needing to read first.",
        inputSchema: {
          path: z.string().describe("File path relative to repo root"),
          append: z
            .string()
            .optional()
            .describe("Text to append to the end of the file"),
          prepend: z
            .string()
            .optional()
            .describe("Text to prepend to the start of the file"),
          find: z
            .string()
            .optional()
            .describe("Text to find (for find-and-replace)"),
          replace: z
            .string()
            .optional()
            .describe("Replacement text (used with find)"),
          message: z.string().optional().describe("Commit message"),
        },
      },
      async ({ path, append, prepend, find, replace, message }) => {
        const existing = await getFile(path);
        if (!existing) {
          return {
            content: [{ type: "text" as const, text: `File not found: ${path}` }],
            isError: true,
          };
        }

        let updated = existing.content;

        if (prepend) updated = prepend + "\n" + updated;
        if (append) updated = updated + "\n" + append;
        if (find !== undefined && replace !== undefined) {
          updated = updated.replaceAll(find, replace);
        }

        const commitMsg = message || `update: ${path}`;
        await putFile(path, updated, commitMsg, existing.sha);

        return {
          content: [{ type: "text" as const, text: `✓ Updated: ${path}` }],
        };
      }
    );

    // --- delete_file ---
    server.registerTool(
      "delete_file",
      {
        title: "Delete File",
        description: "Delete a file from the memory vault.",
        inputSchema: {
          path: z.string().describe("File path relative to repo root"),
        },
      },
      async ({ path }) => {
        const deleted = await deleteFile(path);
        return {
          content: [
            {
              type: "text" as const,
              text: deleted ? `✓ Deleted: ${path}` : `File not found: ${path}`,
            },
          ],
          isError: !deleted,
        };
      }
    );

    // --- list_files ---
    server.registerTool(
      "list_files",
      {
        title: "List Files",
        description:
          "List files and directories at a given path. Use with empty path to see the top-level structure.",
        inputSchema: {
          path: z
            .string()
            .optional()
            .describe("Directory path (omit for root)"),
        },
      },
      async ({ path }) => {
        const items = await listDirectory(path || "");
        if (items.length === 0) {
          return {
            content: [
              { type: "text" as const, text: `No files found at: ${path || "/"}` },
            ],
          };
        }

        const listing = items
          .map((item) => {
            const icon = item.type === "directory" ? "📁" : "📄";
            const size = item.size ? ` (${item.size} bytes)` : "";
            return `${icon} ${item.path}${size}`;
          })
          .join("\n");

        return { content: [{ type: "text" as const, text: listing }] };
      }
    );

    // --- tree ---
    server.registerTool(
      "tree",
      {
        title: "Full Tree",
        description:
          "Show the full directory tree of the entire memory vault. Useful for getting an overview of everything stored.",
        inputSchema: {},
      },
      async () => {
        const files = await getTree();
        if (files.length === 0) {
          return { content: [{ type: "text" as const, text: "Vault is empty." }] };
        }

        const listing = files
          .map((f) => {
            const size = f.size ? ` (${f.size}b)` : "";
            return `  ${f.path}${size}`;
          })
          .join("\n");

        return {
          content: [
            { type: "text" as const, text: `Memory vault contents:\n${listing}` },
          ],
        };
      }
    );

    // --- search ---
    server.registerTool(
      "search",
      {
        title: "Search Vault",
        description:
          "Full-text search across all files in the memory vault. Supports fuzzy matching and prefix search. Returns matching file paths ranked by relevance with text fragments.",
        inputSchema: {
          query: z
            .string()
            .describe("Search term or phrase to find across all vault files"),
        },
      },
      async ({ query }) => {
        const results = await searchVault(query);
        if (results.length === 0) {
          return {
            content: [
              { type: "text" as const, text: `No results found for: "${query}"` },
            ],
          };
        }

        const formatted = results
          .map((r) => `📄 ${r.path}\n   ${r.fragment}`)
          .join("\n\n");

        return { content: [{ type: "text" as const, text: formatted }] };
      }
    );

    // --- read_multiple ---
    server.registerTool(
      "read_multiple",
      {
        title: "Read Multiple Files",
        description:
          "Read multiple files at once. Useful for loading context from several memory files in a single call.",
        inputSchema: {
          paths: z.array(z.string()).describe("Array of file paths to read"),
        },
      },
      async ({ paths }) => {
        const results = await Promise.all(
          paths.map(async (p) => {
            const file = await getFile(p);
            if (!file) return `--- ${p} ---\n[NOT FOUND]`;
            return `--- ${p} ---\n${file.content}`;
          })
        );

        return {
          content: [{ type: "text" as const, text: results.join("\n\n") }],
        };
      }
    );
  },
  {
    // Server options
  },
  {
    basePath: "/api",
    maxDuration: 60,
  }
);

const verifyBearer = async (_req: Request, bearerToken?: string) => {
    if (!bearerToken) return undefined;
    try {
      const payload = await verifyJwt(bearerToken);
      if (
        payload.type !== "access" ||
        payload.sub !== getAllowedEmail() ||
        payload.client_id !== getClientId()
      ) {
        return undefined;
      }
      return {
        token: bearerToken,
        clientId: getClientId(),
        scopes: [(payload.scope as string) || "mcp:tools"],
        expiresAt: payload.exp,
      };
    } catch {
      return undefined;
    }
};

// The resource URL is pinned to our configured base URL so the metadata link
// in a 401 cannot be steered by a spoofed forwarded-host header.
const authedHandler = (req: Request) =>
  withMcpAuth(handler, verifyBearer, {
    required: true,
    resourceUrl: getBaseUrl(req),
  })(req);

export { authedHandler as GET, authedHandler as POST, authedHandler as DELETE };
