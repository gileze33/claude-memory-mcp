# Claude Memory MCP Server

A remote MCP server that gives Claude persistent memory across all surfaces — mobile app, desktop app, Cowork, and Claude Code. Deployed on Vercel, backed by a GitHub repo of markdown files that you can edit locally with any text editor.

This is an independent project. It is not affiliated with or endorsed by Anthropic.

## Architecture

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  Claude Mobile   │     │                  │     │                 │
│  Claude Desktop  │────▶│  Vercel MCP      │────▶│  GitHub Repo    │
│  Claude Cowork   │     │  Server          │     │  (private)      │
│  Claude Code     │     │                  │     │                 │
└─────────────────┘     └──────────────────┘     └────────┬────────┘
                                                          │
                                                    git pull/push
                                                          │
                                                 ┌────────▼────────┐
                                                 │  Local folder    │
                                                 │  ~/Documents/    │
                                                 │  claude-memory   │
                                                 │                  │
                                                 │  Edit with any   │
                                                 │  text editor     │
                                                 └─────────────────┘
```

## Quick Start

### 1. Set up the local vault

```bash
# Requires: git, GitHub CLI (gh)
./scripts/setup-vault.sh
```

This creates a private GitHub repo, clones it locally, sets up a starter folder structure, and installs a cron job that auto-commits and pushes every 5 minutes.

### 2. Deploy the MCP server

```bash
# Push this project to a separate GitHub repo
git init
git add .
git commit -m "init: claude memory mcp server"
gh repo create claude-memory-mcp --private --push --source .

# Deploy to Vercel
npx vercel
```

### 3. Configure environment variables in Vercel

Go to your project settings in the Vercel dashboard and add:

| Variable | Description |
|---|---|
| `GITHUB_TOKEN` | A [fine-grained personal access token](https://github.com/settings/tokens?type=beta) scoped to your vault repo with Contents read/write |
| `GITHUB_REPO` | Your vault repo, e.g. `your-username/claude-memory` |
| `GITHUB_BRANCH` | `main` |
| `ALLOWED_EMAIL` | The one email address allowed to sign in. Sign-in codes are sent here |
| `OAUTH_CLIENT_ID` | Optional. OAuth client ID you enter when adding the connector in Claude. Defaults to `claude-memory` |
| `JWT_SECRET` | Signing key for sign-in and access tokens. Use at least 32 random bytes, e.g. `openssl rand -hex 32` |
| `RESEND_API_KEY` | [Resend](https://resend.com) API key, used to email the sign-in code |
| `BASE_URL` | Optional. Public URL of the server. Defaults to Vercel's production domain (`VERCEL_PROJECT_PRODUCTION_URL`); required when hosting anywhere else |
| `ALLOWED_REDIRECT_URIS` | Optional. Comma-separated exact OAuth redirect URIs. Defaults to Claude's connector callback |
| `GITHUB_API_URL` | Optional. GitHub API base URL, for GitHub Enterprise Server. Defaults to `https://api.github.com` |
| `ALLOW_LOOPBACK_REDIRECT` | Optional. Set to `false` to refuse `http://localhost:<port>/callback` (used by Claude Code) |

Signing in: Claude opens the authorize page, a one-time code is emailed to the vault owner, and the code is typed into that page. Access is only granted to the browser that started the flow.

### 4. Connect Claude to your MCP server

Your MCP endpoint will be at:
```
https://your-app.vercel.app/api/mcp
```

**Claude web, mobile & desktop app:**
Add it as a custom connector in Claude's connector settings: enter the URL above and, under the advanced settings, your OAuth client ID (`claude-memory` unless you set `OAUTH_CLIENT_ID`). No client secret is needed.

**Claude Code:**
```bash
claude mcp add memory --transport http --client-id claude-memory https://your-app.vercel.app/api/mcp
```

**Claude Desktop (via mcp-remote proxy):**
Add to `~/.config/claude/claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["mcp-remote", "https://your-app.vercel.app/api/mcp"]
    }
  }
}
```

**Other MCP clients:**
The server speaks standard MCP with OAuth 2.1 and PKCE, but has only been tested with Claude. Another client needs two things: its OAuth callback URL added to `ALLOWED_REDIRECT_URIS`, and support for a pre-set client ID, since the server does not offer dynamic client registration.

## Vault Structure

```
memory/
  context.md          — Who you are, preferences, current focus
  projects/           — Per-project notes
  references/         — Reference material
trips/                — Travel planning artifacts
```

You can organise it however you like — it's just a folder of markdown files.

## Available MCP Tools

| Tool | Description |
|---|---|
| `read_file` | Read a file's contents |
| `write_file` | Create or overwrite a file |
| `update_file` | Append, prepend, or find-and-replace within a file |
| `delete_file` | Delete a file |
| `list_files` | List a directory's contents |
| `tree` | Show the full vault directory tree |
| `search` | Full-text search across all files |
| `read_multiple` | Read several files in one call |

## Local Editing

The cron job installed by `setup-vault.sh` runs every 5 minutes and:
1. Pulls any remote changes (e.g. files written by Claude via the MCP server)
2. Commits any local changes
3. Pushes to GitHub

You can edit files with any text editor — VS Code, Obsidian, vim, whatever you prefer.

To manually sync:
```bash
cd ~/Documents/claude-memory
git pull && git add -A && git commit -m "manual sync" && git push
```

## Development

```bash
npm install
npm test
```

`npm test` builds the app and runs the test suite against it. The tests start the built server with local stand-ins for the email and GitHub APIs, so they need no accounts, secrets or network access. To re-run the tests without rebuilding, use `npm run test:only`.

## Security Notes

- The vault repo should be **private**.
- Use a **fine-grained** GitHub token scoped only to the vault repo, with Contents read/write and nothing else. Do not use a classic token: it can reach every repo you own.
- The MCP endpoint requires an OAuth access token. Only `ALLOWED_EMAIL` can sign in, by typing an emailed one-time code into the page Claude opens. Never enter that code anywhere else.
- Sessions stay signed in as long as they are used at least once every 30 days, for up to 90 days; after that Claude asks you to sign in by email again.
- Tokens are tied to this server's base URL (issuer and audience), so another deployment's tokens are not accepted here even if it shares the same secret. Do not reuse `JWT_SECRET` across deployments anyway.
- Tokens are stateless JWTs signed with `JWT_SECRET`. The server keeps no list of sessions, so it cannot revoke a single token or notice a stolen one being used. Rotating `JWT_SECRET` is the kill switch: see below.
- On Vercel, scope the secrets to the **Production** environment only and keep **Git Fork Protection** enabled, so preview builds of other people's pull requests never see them.
- Whatever is in the vault is read into Claude's context. Anything that can write to it can steer later conversations, so treat write access as sensitive.

### Signing out every session (rotating `JWT_SECRET`)

Changing `JWT_SECRET` instantly invalidates every access token, refresh token and pending sign-in. Do it when:

- a device or Claude account that was connected may be compromised or lost
- a token may have leaked (for example pasted into a log or a chat)
- you see refreshes in the `/oauth/token` logs that you cannot account for

A leaked refresh token otherwise stays usable for up to 90 days after the sign-in it came from.

1. Generate a new secret (at least 32 characters; shorter values are rejected):
   ```bash
   openssl rand -hex 32
   ```
2. In Vercel, replace the `JWT_SECRET` value under Project Settings → Environment Variables (Production).
3. Redeploy the latest production deployment. Environment variable changes only take effect on a new deployment.
4. Reconnect the connector on each Claude surface you use. Each one will ask for a new emailed sign-in code.

## Cost

- **GitHub:** Free (private repos are free)
- **Vercel:** Free tier is sufficient
- **Resend:** Free tier is sufficient
- **Total: £0**
