import { getBaseUrl } from "@/lib/oauth";

export async function GET(request: Request) {
  const base = getBaseUrl(request);
  return Response.json({
    resource: `${base}/api/mcp`,
    authorization_servers: [base],
    scopes_supported: ["mcp:tools"],
  });
}
