#!/usr/bin/env node
/**
 * Tests for the read-only Bash auto-approve hook.
 *
 * Spawns the hook exactly as Claude Code does (JSON on stdin) and asserts the
 * decision: 'allow' (auto-approved, prints the allow JSON) or 'prompt' (stays
 * silent => normal permission flow). No dependencies; run with `node` or
 * `npm test`.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'auto-approve-readonly-bash.mjs');

function decide(command) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`hook exited ${r.status} for: ${command}\n${r.stderr}`);
  const out = r.stdout.trim();
  if (out === '') return 'prompt';
  return JSON.parse(out)?.hookSpecificOutput?.permissionDecision === 'allow' ? 'allow' : 'prompt';
}

// Commands that MUST be auto-approved (provably read-only).
const ALLOW = [
  // basic read-only + pipelines
  'grep -rn foo .',
  'grep foo file | sort | uniq -c | head',
  'cat file.txt',
  'ls -la && pwd',
  'echo hello',
  'wc -l file',
  'cut -d, -f1 file',
  'jq ".foo" data.json',
  // find / fd (no exec)
  "find . -name '*.js'",
  'fd pattern',
  'fd -e js pattern',
  // sed read-only programs (require -n)
  "sed -n '1,10p' file",
  "sed -n 's/foo/bar/p' file",
  "sed -n 's/foo/bar/gp' file",
  "sed -n '/error/p' file",
  "sed -n 's/were/x/p' file", // 'w'/'e' as content, not commands
  // awk inline read-only
  "awk '{print $1}' file",
  "awk -F, '{print $2}' data.csv",
  // git read-only
  'git status',
  'git log --oneline -5',
  'git diff HEAD~1',
  'git show HEAD',
  'git branch -a',
  'git grep foo',
  'git grep -n foo',
  'git config --get user.email',
  'git config --list',
  'git -c color.ui=false log', // benign config key stays allowed
  // dev lane
  'npm test',
  'npm run lint',
  'npx tsc --noEmit',
];

// Commands that MUST NOT be auto-approved (mutate / execute / unknown).
const PROMPT = [
  // --- the gaps this change fixes ---
  'fd . -X rm',                       // fd batch-exec
  'fd pattern --exec-batch rm',
  "yq -i '.a=1' config.yaml",         // yq in-place
  "yq --inplace '.a=1' config.yaml",
  "sed -n 'e id' file",               // sed execute command
  "sed -n '1e cat /etc/passwd' file",
  "sed -n 's/a/b/e' file",            // sed s///e execute flag
  "sed -n 's/a/b/w out' file",        // sed s///w write flag
  "sed -n 'w out' file",              // sed write command
  "sed -n 'r /etc/passwd' file",      // sed read-file command
  'sed -nf prog.sed file',            // sed program from file
  'awk -f evil.awk file',             // awk program from file
  "gawk -i inplace '{print}' file",   // gawk in-place via library
  "gawk -f prog.awk file",
  "git -c core.pager='touch PWNED' log",
  "git -c core.sshCommand='x' log",
  'git -c diff.external=rm diff',
  "git -c alias.l='!sh -c rm' log",
  "git grep -O'rm -rf x' foo",        // git grep open-in-pager
  'git grep --open-files-in-pager=rm foo',
  'git config user.name evil',        // set, no read flag
  'git config --get user.name evil',  // read flag masking a set value
  // awk system() with whitespace before the paren (must not slip past the filter)
  'awk \'BEGIN{system ("rm x")}\' file',
  'awk \'BEGIN{system\t("rm x")}\' file',
  'gawk \'BEGIN{system  ("rm x")}\' file',
  // leading env-assignments can inject code into an allowlisted command
  'GIT_EXTERNAL_DIFF=evil git diff HEAD~1',
  'GIT_SSH_COMMAND=evil git ls-remote origin',
  'GIT_PAGER=evil git log',
  'PAGER=evil git log',
  'LD_PRELOAD=/tmp/evil.so grep foo file',
  'DYLD_INSERT_LIBRARIES=/tmp/e.dylib cat file',
  'FOO=bar grep foo file',            // conservative: any assignment => prompt
  // --- pre-existing controls (must keep prompting) ---
  'rm -rf foo',
  'echo hi > out.txt',
  'grep foo $(cat x)',
  'cat <(rm x)',
  'cat file; rm x',
  'find . -exec rm {} +',
  'find . -delete',
  'sort -o out.txt file',
  'awk \'{system("rm x")}\' file',
  'tee file',
  'curl http://evil',
  'node script.js',
  'sed -i s/a/b/ file',
];

let failures = 0;
const check = (command, want) => {
  let got;
  try { got = decide(command); } catch (e) { got = `ERROR(${e.message})`; }
  if (got !== want) {
    failures++;
    console.error(`✗ want ${want}, got ${got}: ${command}`);
  }
};

for (const c of ALLOW) check(c, 'allow');
for (const c of PROMPT) check(c, 'prompt');

const total = ALLOW.length + PROMPT.length;
if (failures) {
  console.error(`\nFAIL: ${failures}/${total} cases`);
  process.exit(1);
}
console.log(`OK: ${total} cases passed (${ALLOW.length} allow, ${PROMPT.length} prompt)`);
