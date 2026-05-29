#!/usr/bin/env bash
#
# Installs the read-only Bash auto-approve hook for Claude Code (personal /
# global scope). Copies the script to ~/.claude/hooks/ and merges the
# PreToolUse hook into ~/.claude/settings.json (with a backup).
#
# Safe to re-run: it won't add a duplicate hook entry.
#
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLAUDE_DIR="${HOME}/.claude"
HOOKS_DIR="${CLAUDE_DIR}/hooks"
SETTINGS="${CLAUDE_DIR}/settings.json"
SCRIPT_NAME="auto-approve-readonly-bash.mjs"
CMD='node "$HOME/.claude/hooks/auto-approve-readonly-bash.mjs" 2>/dev/null || true'

echo "→ Installing to ${HOOKS_DIR}"
mkdir -p "${HOOKS_DIR}"
cp "${SRC_DIR}/hooks/${SCRIPT_NAME}" "${HOOKS_DIR}/${SCRIPT_NAME}"

if ! command -v node >/dev/null 2>&1; then
  echo "⚠  'node' is not on your PATH. The hook is installed but will be a"
  echo "   no-op until Node is available."
fi

if ! command -v jq >/dev/null 2>&1; then
  echo
  echo "jq not found — can't auto-merge settings.json."
  echo "Add the 'hooks' block from settings.snippet.json to ${SETTINGS} manually."
  echo "Then reload Claude Code (restart or open /hooks)."
  exit 0
fi

# Ensure a settings.json exists.
[ -f "${SETTINGS}" ] || echo '{}' > "${SETTINGS}"

# Already installed?
if jq -e --arg c "${CMD}" \
  '.hooks.PreToolUse[]? | select(.matcher=="Bash") | .hooks[]? | select(.command==$c)' \
  "${SETTINGS}" >/dev/null 2>&1; then
  echo "✓ Hook already present in ${SETTINGS} — nothing to do."
  exit 0
fi

BACKUP="${SETTINGS}.bak.$(date +%Y%m%d%H%M%S)"
cp "${SETTINGS}" "${BACKUP}"
echo "→ Backed up settings to ${BACKUP}"

TMP="$(mktemp)"
jq --arg c "${CMD}" '
  .hooks //= {} |
  .hooks.PreToolUse //= [] |
  .hooks.PreToolUse += [{
    "matcher": "Bash",
    "hooks": [{ "type": "command", "command": $c, "timeout": 10 }]
  }]
' "${SETTINGS}" > "${TMP}"

mv "${TMP}" "${SETTINGS}"
echo "✓ Merged PreToolUse/Bash hook into ${SETTINGS}"
echo
echo "Reload Claude Code once (restart, or open /hooks) to activate it."
