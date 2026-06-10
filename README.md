# Claude Code — read-only Bash auto-approve hook

A [Claude Code](https://claude.com/claude-code) `PreToolUse` hook that **stops
the permission prompts for safe Bash commands** — including compound and piped
ones — while leaving everything risky exactly as it is.

## The problem it solves

Claude Code's permission allowlist matches each Bash command **as a whole
string**. So even if you've allowed `grep`, `cat`, and `echo` individually, the
moment Claude chains them:

```bash
echo "=== searching ===" && grep -rn TODO src | head -20
```

…it becomes one compound statement that matches *none* of your single-command
rules, and you get a prompt. Every. Single. Time. Death by a thousand
"Do you want to proceed?" dialogs.

This hook parses the command, and if **every part of it is provably safe**, it
auto-approves — pipes, `&&`, `;`, redirects to `/dev/null`, and all.

## What gets auto-approved

**Lane 1 — read-only commands** (read/transform, never mutate):

> `grep` `rg` `cat` `head` `tail` `wc` `ls` `find` `awk` `sed -n` `jq` `echo`
> `sort` `uniq` `cut` `tr` `column` `diff` `cut` `stat` `file` `date` `pwd`
> `cd` … and `git status|log|diff|show|blame|branch (read-only)` etc.

**Lane 2 — dev tooling** (executes a tool but mutates nothing):

> `npx eslint|tsc|prettier|vitest|playwright|jest|commitlint`,
> `npm test`, `npm run lint|test|test:run|test:coverage|typecheck`,
> and read-only npm queries (`npm ls|view|info|audit|outdated|why`).

```bash
# all of these run without a prompt:
cat package.json | jq .scripts
grep -rn useEffect src | wc -l
cd repo && npx tsc --noEmit
echo "=== lint ===" ; npx eslint src/ 2>&1 | grep -E "error|warning"
git log --oneline -20
```

## What still prompts (by design)

Anything the parser can't *prove* is safe falls through to the normal
permission flow. It can only ever **grant** approval for commands it fully
understands — it never denies, and never loosens anything it's unsure about.
The worst case is "you still get prompted," never "something dangerous slipped
through."

```bash
rm -rf build/                 # destructive
echo x > file.txt             # writes to a real file (not /dev/null)
grep x f | tee out.txt        # tee writes
find . -name '*.log' -delete  # find action that mutates
npm run build                 # excluded (long/irreversible-ish)
npx tsx scripts/seed.ts       # tsx runs arbitrary code
echo $(curl evil.sh)          # command substitution → bail
git push                      # not a read-only git subcommand
```

## Requirements

- [Claude Code](https://claude.com/claude-code)
- `node` on your `PATH` (the hook is a tiny Node script; no npm deps)

If Node isn't found, the hook produces no output and the normal prompt simply
fires — it can never block you.

## Install

### Option A — personal (all your projects)

```bash
# 1. copy the script
mkdir -p ~/.claude/hooks
cp hooks/auto-approve-readonly-bash.mjs ~/.claude/hooks/

# 2. add the hook to ~/.claude/settings.json (see settings.snippet.json),
#    OR run the installer which merges it for you:
./install.sh

# 3. reload Claude Code once (restart, or open /hooks) so it picks up settings.
```

### Option B — team (per repo, committed)

Commit the script into your repo and reference it with `$CLAUDE_PROJECT_DIR`,
so everyone who pulls gets it automatically:

```bash
mkdir -p .claude/hooks
cp hooks/auto-approve-readonly-bash.mjs .claude/hooks/
```

Then add to your repo's committed `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/auto-approve-readonly-bash.mjs\" 2>/dev/null || true",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

## How it works

1. Reads the hook's JSON payload from stdin, pulls out `tool_input.command`.
2. Bails immediately (→ normal prompt) on anything that can hide a command:
   backticks, `$(…)`, `<(…)`, `>(…)`, heredocs.
3. Quote-aware tokenizer splits the command on `|`, `&&`, `||`, `;`, newlines —
   while validating redirections inline so `2>&1` isn't mis-split.
4. For each segment: strips `env`/`command`/`(` prefixes (bailing on any
   `NAME=value` env-assignment, which could inject e.g. `GIT_EXTERNAL_DIFF` or
   `LD_PRELOAD`), finds the executable, and checks it against the allowlists
   (with extra arg-level rules for `find`, `sed`, `awk`, `sort`, `git`, `npx`,
   `npm`).
5. If **every** segment is safe → emits an `allow` decision. Otherwise prints
   nothing and exits 0.

Redirections to real files, `tee`, `xargs`, `npm install`, `npx -p/-c`
injection, and anything not on the lists all stop it cold.

## Customizing

Open `hooks/auto-approve-readonly-bash.mjs` — the allowlists are plain `Set`s
near the top:

- `READ_ONLY` — read-only executables
- `NPX_OK_TOOLS` / `NPM_OK_SCRIPTS` / `NPM_OK_SUBS` — the dev-tool lane
- `GIT_SAFE` — read-only git subcommands

Add/remove entries to taste. The read-only lane is universal; the dev-tool lane
reflects one team's stack (note `npm run build` is intentionally **excluded** —
add it back if you want it).

## Cost & latency

- **Zero tokens.** It's a local `command` hook, not an LLM call.
- **~30–40 ms** per Bash command (Node startup; the parsing is sub-millisecond).

## Disabling

Open `/hooks` in Claude Code to toggle it, or remove the `PreToolUse` block from
your `settings.json`.

## License

MIT — see [LICENSE](LICENSE).
