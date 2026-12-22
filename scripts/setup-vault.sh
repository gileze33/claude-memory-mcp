#!/bin/bash
set -euo pipefail

# =============================================================================
# Claude Memory Vault — Local Setup
#
# This script:
#   1. Creates (or connects to) a private GitHub repo for your memory vault
#   2. Sets up a local clone in the directory you choose
#   3. Installs a cron job that auto-commits and pushes every 5 minutes
#   4. Creates a starter folder structure
#
# Prerequisites:
#   - git installed and configured
#   - GitHub CLI (gh) installed and authenticated — https://cli.github.com
#   - macOS (uses crontab; for Linux, works the same)
# =============================================================================

BLUE='\033[0;34m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${BLUE}╔══════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║   Claude Memory Vault — Local Setup          ║${NC}"
echo -e "${BLUE}╚══════════════════════════════════════════════╝${NC}"
echo

# --- Check prerequisites ---
command -v git >/dev/null 2>&1 || { echo -e "${RED}Error: git is not installed.${NC}"; exit 1; }
command -v gh >/dev/null 2>&1 || { echo -e "${RED}Error: GitHub CLI (gh) is not installed. Install from https://cli.github.com${NC}"; exit 1; }

# Check gh auth
if ! gh auth status >/dev/null 2>&1; then
  echo -e "${RED}Error: GitHub CLI is not authenticated. Run 'gh auth login' first.${NC}"
  exit 1
fi

# --- Configuration ---
GITHUB_USERNAME=$(gh api user --jq .login)

read -rp "Repo name [claude-memory]: " REPO_NAME
REPO_NAME=${REPO_NAME:-claude-memory}

DEFAULT_DIR="$HOME/Documents/$REPO_NAME"
read -rp "Local vault directory [$DEFAULT_DIR]: " VAULT_DIR
VAULT_DIR=${VAULT_DIR:-$DEFAULT_DIR}

read -rp "Sync interval in minutes [5]: " SYNC_INTERVAL
SYNC_INTERVAL=${SYNC_INTERVAL:-5}

FULL_REPO="$GITHUB_USERNAME/$REPO_NAME"
echo
echo -e "${YELLOW}Settings:${NC}"
echo "  GitHub repo:  $FULL_REPO"
echo "  Local path:   $VAULT_DIR"
echo "  Sync every:   ${SYNC_INTERVAL} minutes"
echo
read -rp "Continue? (y/N): " CONFIRM
[[ "$CONFIRM" =~ ^[Yy]$ ]] || { echo "Aborted."; exit 0; }

# --- Step 1: Create or connect to GitHub repo ---
echo
echo -e "${BLUE}→ Checking GitHub repo...${NC}"

if gh repo view "$FULL_REPO" >/dev/null 2>&1; then
  echo -e "${GREEN}  Repo $FULL_REPO already exists.${NC}"
else
  echo -e "${YELLOW}  Creating private repo $FULL_REPO...${NC}"
  gh repo create "$REPO_NAME" --private --description "Claude memory vault — persistent context for AI conversations"
  echo -e "${GREEN}  ✓ Created.${NC}"
fi

# --- Step 2: Clone or init local directory ---
echo
echo -e "${BLUE}→ Setting up local directory...${NC}"

if [ -d "$VAULT_DIR/.git" ]; then
  echo -e "${GREEN}  Git repo already exists at $VAULT_DIR${NC}"
elif [ -d "$VAULT_DIR" ]; then
  # Directory exists but no git — init and connect
  echo -e "${YELLOW}  Directory exists, initialising git...${NC}"
  cd "$VAULT_DIR"
  git init
  git remote add origin "https://github.com/$FULL_REPO.git"
  git checkout -b main 2>/dev/null || true
else
  echo -e "${YELLOW}  Cloning $FULL_REPO...${NC}"
  # Try clone first; if empty repo, mkdir and init
  if ! git clone "https://github.com/$FULL_REPO.git" "$VAULT_DIR" 2>/dev/null; then
    mkdir -p "$VAULT_DIR"
    cd "$VAULT_DIR"
    git init
    git remote add origin "https://github.com/$FULL_REPO.git"
    git checkout -b main 2>/dev/null || true
  fi
fi

cd "$VAULT_DIR"
echo -e "${GREEN}  ✓ Local vault ready at $VAULT_DIR${NC}"

# --- Step 3: Create starter structure ---
echo
echo -e "${BLUE}→ Creating starter structure...${NC}"

create_if_missing() {
  local filepath="$1"
  local content="$2"
  if [ ! -f "$filepath" ]; then
    mkdir -p "$(dirname "$filepath")"
    echo "$content" > "$filepath"
    echo -e "  ${GREEN}Created${NC} $filepath"
  else
    echo -e "  ${YELLOW}Exists${NC}  $filepath"
  fi
}

create_if_missing "memory/context.md" "# Context

Who I am, what I'm working on, and what's top of mind.

## About Me

<!-- Add key facts about yourself that you want Claude to always know -->

## Current Focus

<!-- What are you actively working on? -->

## Preferences

<!-- How do you like Claude to respond? Formatting, tone, etc. -->
"

create_if_missing "memory/projects/.gitkeep" ""

create_if_missing "memory/references/.gitkeep" ""

create_if_missing "trips/.gitkeep" ""

create_if_missing "README.md" "# Claude Memory Vault

Persistent markdown knowledge base accessible from all Claude surfaces via MCP.

## Structure

- \`memory/\` — Context, preferences, and background for Claude
  - \`context.md\` — Core identity and current focus
  - \`projects/\` — Per-project notes and context
  - \`references/\` — Reference material Claude can look up
- \`trips/\` — Travel planning artifacts

## Access

This vault is exposed via a remote MCP server deployed on Vercel.
All Claude surfaces (mobile, desktop, Cowork, Claude Code) connect to it.
"

# Initial commit if needed
if ! git log --oneline -1 >/dev/null 2>&1; then
  git add -A
  git commit -m "init: claude memory vault"
  git push -u origin main 2>/dev/null || git push --set-upstream origin main
  echo -e "${GREEN}  ✓ Initial commit pushed.${NC}"
fi

# --- Step 4: Install cron job ---
echo
echo -e "${BLUE}→ Installing sync cron job...${NC}"

# Create the sync script
SYNC_SCRIPT="$VAULT_DIR/.sync.sh"
cat > "$SYNC_SCRIPT" << 'SYNCEOF'
#!/bin/bash
# Claude Memory Vault — auto-sync script
# Commits and pushes any changes, pulls remote changes first

cd "VAULT_DIR_PLACEHOLDER" || exit 1

# Pull any remote changes first (e.g. from MCP writes)
git pull --rebase --quiet 2>/dev/null || true

# Check for local changes
if git diff --quiet && git diff --cached --quiet && [ -z "$(git ls-files --others --exclude-standard)" ]; then
  exit 0  # Nothing to sync
fi

# Commit and push
git add -A
git commit --quiet -m "auto-sync: $(date +%Y-%m-%d_%H:%M:%S)" 2>/dev/null || true
git push --quiet 2>/dev/null || true
SYNCEOF

# Replace placeholder with actual path
sed -i '' "s|VAULT_DIR_PLACEHOLDER|$VAULT_DIR|g" "$SYNC_SCRIPT" 2>/dev/null || \
sed -i "s|VAULT_DIR_PLACEHOLDER|$VAULT_DIR|g" "$SYNC_SCRIPT"

chmod +x "$SYNC_SCRIPT"

# Add to crontab (remove any existing entry for this vault first)
CRON_LINE="*/$SYNC_INTERVAL * * * * $SYNC_SCRIPT"
( crontab -l 2>/dev/null | grep -v "$SYNC_SCRIPT" ; echo "$CRON_LINE" ) | crontab -

echo -e "${GREEN}  ✓ Cron job installed: syncs every $SYNC_INTERVAL minutes${NC}"
echo -e "  Script: $SYNC_SCRIPT"

# --- Step 5: Generate a GitHub fine-grained token reminder ---
echo
echo -e "${BLUE}╔══════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║   Setup Complete!                            ║${NC}"
echo -e "${BLUE}╚══════════════════════════════════════════════╝${NC}"
echo
echo -e "${GREEN}Your vault is at:${NC} $VAULT_DIR"
echo -e "${GREEN}Your repo is at:${NC} https://github.com/$FULL_REPO"
echo
echo -e "${YELLOW}Next steps:${NC}"
echo
echo "1. Create a GitHub fine-grained personal access token:"
echo "   → https://github.com/settings/tokens?type=beta"
echo "   → Select only the '$REPO_NAME' repository"
echo "   → Grant 'Contents' read & write permission"
echo "   → Copy the token for use in Vercel env vars"
echo
echo "2. Deploy the MCP server to Vercel:"
echo "   → Push the claude-memory-mcp project to a separate repo"
echo "   → Connect it to Vercel"
echo "   → Set these environment variables in Vercel:"
echo "     GITHUB_TOKEN=<your fine-grained token>"
echo "     GITHUB_REPO=$FULL_REPO"
echo "     GITHUB_BRANCH=main"
echo "     ALLOWED_EMAIL=<the email address allowed to sign in>"
echo "     JWT_SECRET=<random secret, e.g. openssl rand -hex 32>"
echo "     RESEND_API_KEY=<API key from resend.com, used to email sign-in codes>"
echo
echo "3. Connect Claude to your MCP server:"
echo "   → Your MCP endpoint will be: https://<your-vercel-app>.vercel.app/api/mcp"
echo "   → Add it as a remote MCP server in Claude settings"
echo
echo "4. For Claude Code, add to your MCP config:"
echo '   claude mcp add memory --transport http https://<your-vercel-app>.vercel.app/api/mcp'
echo
echo -e "${GREEN}Edit files in $VAULT_DIR with any text editor.${NC}"
echo -e "${GREEN}Changes sync to GitHub every $SYNC_INTERVAL minutes automatically.${NC}"
