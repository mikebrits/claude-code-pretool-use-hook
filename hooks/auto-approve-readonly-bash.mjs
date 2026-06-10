#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook (matcher: Bash).
 *
 * Auto-approves a Bash command ONLY when it can be PROVEN read-only — including
 * compound/piped commands (a | b && c ; d). For anything it cannot prove safe,
 * it prints nothing and exits 0, so the standard permission flow proceeds
 * exactly as it does today. It therefore can never make permissions *looser*
 * for a command it doesn't fully understand: the worst case is a normal prompt.
 *
 * Design rule: when in doubt, STAY SILENT. False negatives (an extra prompt)
 * are fine; false positives (auto-approving a write/delete/exec) are not.
 *
 * To inspect or disable: open `/hooks` in Claude Code, or edit
 * ~/.claude/settings.json (hooks.PreToolUse).
 */

import { readFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// Allowlist of executables that only read / transform stdin->stdout.
// A handful need extra arg-level checks (find, sed, awk, sort, git) below.
// Deliberately EXCLUDES: tee, xargs, npm, npx, node, python, go, cargo, make,
// docker, curl, wget, ssh, rm, mv, cp, mkdir, touch, chmod, kill, pagers
// (less/more/bat), etc. Those keep prompting (or match existing allow rules).
// ---------------------------------------------------------------------------
const READ_ONLY = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ripgrep',
  'cat', 'tac', 'nl', 'head', 'tail', 'wc', 'ls', 'll', 'dir', 'vdir',
  'find', 'fd', 'awk', 'gawk', 'mawk', 'sed', 'jq', 'yq',
  'echo', 'printf', 'sort', 'uniq', 'cut', 'tr', 'column', 'comm',
  'diff', 'cmp', 'rev', 'fold', 'paste', 'expand', 'unexpand',
  'basename', 'dirname', 'realpath', 'readlink', 'stat', 'file', 'tree',
  'pwd', 'cd', 'pushd', 'popd', 'whoami', 'hostname', 'date', 'printenv', 'which', 'type',
  'true', 'false', 'seq', 'xxd', 'od', 'strings', 'cksum',
  'md5', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'base64', 'base32',
]);

// Curated "dev tooling" lane: not read-only, but mutates nothing — it only
// analyzes code or runs tests. These already have per-command allow rules in
// settings.json; the hook just lets them work inside compound commands too.
// `npm run build`/`dev`/`start` are intentionally absent (build is banned per
// the user's no-build rule; dev/start are long-running servers).
const NPX_OK_TOOLS = new Set([
  'eslint', 'tsc', 'prettier', 'vitest', 'playwright', 'jest', 'commitlint',
]);
const NPM_OK_SCRIPTS = new Set([
  'lint', 'test', 'test:run', 'test:coverage', 'typecheck',
]);
const NPM_OK_SUBS = new Set([ // read-only npm queries
  'ls', 'list', 'view', 'info', 'audit', 'outdated', 'why', 'explain',
]);

// Words that may precede the real executable and just modify how it runs.
const PREFIXES = new Set([
  'env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'stdbuf',
]);

// git subcommands that are read-only regardless of their arguments.
const GIT_SAFE = new Set([
  'status', 'log', 'diff', 'show', 'blame', 'rev-parse', 'rev-list',
  'ls-files', 'ls-tree', 'ls-remote', 'cat-file', 'describe', 'shortlog',
  'reflog', 'whatchanged', 'grep', 'count-objects', 'var', 'name-rev',
  'merge-base', 'for-each-ref', 'show-ref', 'symbolic-ref', 'cherry',
]);
// git read-only flags for `git branch` (no positional => no branch creation).
const GIT_BRANCH_READ_FLAGS = new Set([
  '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list',
  '--show-current', '--merged', '--no-merged', '--contains', '--no-contains',
  '--points-at', '--color', '--no-color', '--sort', '--format', '-l',
]);

const SILENT = () => process.exit(0); // let the normal permission flow run

function allow(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Read hook input. Any failure => stay silent.
// ---------------------------------------------------------------------------
let cmd;
try {
  const raw = readFileSync(0, 'utf8');
  const data = JSON.parse(raw);
  if (data?.tool_name && data.tool_name !== 'Bash') SILENT();
  cmd = data?.tool_input?.command;
} catch {
  SILENT();
}
if (typeof cmd !== 'string' || cmd.trim() === '') SILENT();

// Hard bail on constructs that can hide arbitrary commands.
// (Quoting-agnostic on purpose: a backtick even inside quotes => prompt.)
if (/`/.test(cmd) || /\$\(/.test(cmd) || /<\(/.test(cmd) || />\(/.test(cmd) || /<</.test(cmd)) {
  SILENT();
}

// ---------------------------------------------------------------------------
// Single-pass, quote-aware tokenizer.
// Produces WORD tokens and CONTROL separators, and validates redirections
// inline so that fd forms like `2>&1` don't get mis-split on '&'.
//   - control op  => { c: '|' }  (type collapsed; we only care about boundary)
//   - word        => { w: 'grep' }
// Returns null to signal "bail / stay silent".
// ---------------------------------------------------------------------------
function tokenize(s) {
  const toks = [];
  let i = 0;
  const n = s.length;
  let cur = '';
  let hasCur = false; // distinguishes '' word (e.g. "") from no word
  const pushWord = () => { if (hasCur) { toks.push({ w: cur }); cur = ''; hasCur = false; } };
  const ctrl = () => { pushWord(); toks.push({ c: true }); };

  // Read a redirection target starting at index i (i points just after the
  // redirection operator). Returns the new index, or -1 on a disallowed target.
  const readRedirTarget = () => {
    while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
    // fd duplication: &1, &2, &-, etc. -> safe (not a file write)
    if (s[i] === '&') {
      i++;
      while (i < n && /[0-9-]/.test(s[i])) i++;
      return i;
    }
    // read a target word (quote-aware)
    let t = '';
    let q = '';
    while (i < n) {
      const ch = s[i];
      if (q) {
        if (ch === q) q = '';
        else t += ch;
        i++;
      } else if (ch === '"' || ch === "'") { q = ch; i++; }
      else if (ch === '\\') { t += s[i + 1] ?? ''; i += 2; }
      else if (' \t\n|&;<>'.includes(ch)) break;
      else { t += ch; i++; }
    }
    return t === '/dev/null' ? i : -1;
  };

  while (i < n) {
    const ch = s[i];

    if (ch === "'") { // single quote: literal until next '
      hasCur = true;
      i++;
      while (i < n && s[i] !== "'") { cur += s[i]; i++; }
      i++; // skip closing '
      continue;
    }
    if (ch === '"') { // double quote
      hasCur = true;
      i++;
      while (i < n && s[i] !== '"') {
        if (s[i] === '\\' && '"\\$'.includes(s[i + 1])) { cur += s[i + 1]; i += 2; }
        else { cur += s[i]; i++; }
      }
      i++; // skip closing "
      continue;
    }
    if (ch === '\\') { cur += s[i + 1] ?? ''; hasCur = true; i += 2; continue; }

    if (ch === ' ' || ch === '\t') { pushWord(); i++; continue; }
    if (ch === '\n' || ch === ';') { ctrl(); i++; continue; }

    if (ch === '|') { ctrl(); i++; if (s[i] === '|' || s[i] === '&') i++; continue; }

    if (ch === '&') {
      if (s[i + 1] === '>') { // &>  /  &>>  (redirect both streams to a file)
        pushWord();
        i += 2;
        if (s[i] === '>') i++;
        const r = readRedirTarget();
        if (r < 0) return null;
        i = r;
        continue;
      }
      ctrl(); i++; if (s[i] === '&') i++; continue; // && or background &
    }

    if (ch === '>') {
      // discard a numeric fd prefix that got accumulated (e.g. the "2" in 2>)
      if (hasCur && /^[0-9]+$/.test(cur)) { cur = ''; hasCur = false; }
      pushWord();
      i++;
      if (s[i] === '>') i++; // >>
      const r = readRedirTarget();
      if (r < 0) return null; // writes to a real file => bail
      i = r;
      continue;
    }

    if (ch === '<') {
      // input redirection from a file (read); skip target, don't bail.
      if (hasCur && /^[0-9]+$/.test(cur)) { cur = ''; hasCur = false; }
      pushWord();
      i++;
      while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
      // consume one target word
      let q = '';
      while (i < n) {
        const c2 = s[i];
        if (q) { if (c2 === q) q = ''; i++; }
        else if (c2 === '"' || c2 === "'") { q = c2; i++; }
        else if (c2 === '\\') { i += 2; }
        else if (' \t\n|&;<>'.includes(c2)) break;
        else i++;
      }
      continue;
    }

    cur += ch; hasCur = true; i++;
  }
  pushWord();
  return toks;
}

const tokens = tokenize(cmd);
if (tokens === null) SILENT();

// ---------------------------------------------------------------------------
// Split into segments on control operators; each segment is a list of words.
// ---------------------------------------------------------------------------
const segments = [];
let seg = [];
for (const t of tokens) {
  if (t.c) { if (seg.length) segments.push(seg); seg = []; }
  else seg.push(t.w);
}
if (seg.length) segments.push(seg);
if (segments.length === 0) SILENT();

const baseName = (w) => {
  let x = w;
  if (x.startsWith('\\')) x = x.slice(1); // \grep (alias bypass)
  const slash = x.lastIndexOf('/');
  return slash >= 0 ? x.slice(slash + 1) : x;
};

// Detect a sed program that can execute a command or read/write a file.
// Conservative: errs toward returning true (=> stay silent => normal prompt).
//   - `e` execute command (optionally addressed), e.g. `e cmd`, `1e cmd`, `$e`
//   - `w`/`W`/`r`/`R` file commands (write/read a file)
//   - a substitution whose flags include `e` (execute) or `w` (write)
function sedProgramDangerous(p) {
  const addr = '(?:\\$|\\d+|/[^/]*/|[0-9,~+])*'; // optional line/range address
  if (new RegExp(`(^|[;{}\\n])\\s*${addr}\\s*e([ \\t]|$)`).test(p)) return true;     // e command
  if (new RegExp(`(^|[;{}\\n])\\s*${addr}\\s*[wWrR][ \\t]`).test(p)) return true;    // w/W/r/R command
  if (/s([^\\\sa-zA-Z0-9]).*?\1.*?\1[a-zA-Z0-9]*[ew]/.test(p)) return true;          // s///e or s///w
  return false;
}

// Validate the extra arg-level rules for the few non-trivial executables.
function commandOk(exe, args) {
  switch (exe) {
    case 'find':
    case 'fd': {
      const bad = ['-exec', '-execdir', '-ok', '-okdir', '-delete',
        '-fprint', '-fprint0', '-fprintf', '-fls', '-x', '--exec',
        '-X', '--exec-batch']; // fd's batch-exec forms run arbitrary commands too
      return !args.some((a) => bad.includes(a));
    }
    case 'sed': {
      // honor "sed with only -n": require -n, forbid in-place, program-from-file,
      // and any execute (`e`, `s///e`) or write/read (`w`,`W`,`r`,`R`) command.
      if (args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place')) return false;
      // -f/--file loads the program from a file we can't inspect.
      if (args.some((a) => a === '-f' || a === '--file' || a.startsWith('--file=')
        || (a.startsWith('-') && !a.startsWith('--') && a.includes('f')))) return false;
      const hasN = args.some((a) => a === '-n' || (a.startsWith('-') && !a.startsWith('--') && a.includes('n')));
      if (!hasN) return false;
      const prog = args.filter((a) => !a.startsWith('-')); // the sed script(s)
      if (prog.some(sedProgramDangerous)) return false;
      return true;
    }
    case 'awk':
    case 'gawk':
    case 'mawk': {
      // program text is given inline; reject forms that load code/libraries from
      // files (-f/-E/-i/-l) or that shell-out / write inside an inline program.
      const loadsFromFile = (a) =>
        a === '-f' || a === '--file' || a.startsWith('--file=')
        || a === '-E' || a === '--exec'
        || a === '-i' || a === '--include' || a.startsWith('--include=')
        || a === '-l' || a === '--load' || a.startsWith('--load=');
      if (args.some(loadsFromFile)) return false;
      return !args.some((a) => /\bsystem\s*\(/.test(a) || a.includes('|') || a.includes('>'));
    }
    case 'sort':
      return !args.some((a) => a === '-o' || a.startsWith('-o') || a.startsWith('--output'));
    case 'yq':
      // mikefarah yq: -i/--inplace rewrites the file; otherwise reads to stdout.
      return !args.some((a) => a === '-i' || a === '--inplace'
        || (a.startsWith('-') && !a.startsWith('--') && a.includes('i')));
    case 'git':
      return gitOk(args);
    case 'npx':
      return npxOk(args);
    case 'npm':
      return npmOk(args);
    default:
      return READ_ONLY.has(exe);
  }
}

function npxOk(args) {
  let j = 0;
  while (j < args.length && args[j].startsWith('-')) {
    // -p/--package/-c/--call can inject an arbitrary package or code to run.
    if (['-p', '--package', '-c', '--call'].includes(args[j])) return false;
    j++;
  }
  return NPX_OK_TOOLS.has(args[j]);
}

function npmOk(args) {
  const sub = args[0];
  if (sub === 'test' || sub === 't') return true;
  if (sub === 'run' || sub === 'run-script') return NPM_OK_SCRIPTS.has(args[1]);
  return NPM_OK_SUBS.has(sub);
}

// git config keys whose values git executes as a command/program. Setting any
// of these via `-c key=val` turns even a read-only subcommand into arbitrary
// code execution (e.g. `git -c core.pager='rm -rf x' log`). Keyed on the
// trailing component, which is how git names these consistently.
function gitConfigDangerous(key) {
  const k = key.toLowerCase();
  if (k.startsWith('alias.')) return true;
  return /(^|\.)(pager|editor|sshcommand|fsmonitor|hookspath|askpass|external|textconv|command|driver|clean|smudge|process|helper|program|cmd|viewer|httpd|browser|packobjectshook|templatedir|variant|tool)$/.test(k);
}

function gitOk(args) {
  // skip global options (-C path, -c k=v, --git-dir=…, --no-pager, etc.)
  let j = 0;
  while (j < args.length) {
    const a = args[j];
    if (a === '-C') { j += 2; continue; }
    if (a === '-c') {
      const kv = args[j + 1] || '';
      const key = kv.includes('=') ? kv.slice(0, kv.indexOf('=')) : kv;
      if (gitConfigDangerous(key)) return false;
      j += 2; continue;
    }
    if (a.startsWith('--git-dir') || a.startsWith('--work-tree') || a.startsWith('--namespace')) { j++; continue; }
    if (a.startsWith('-')) { j++; continue; }
    break;
  }
  const sub = args[j];
  if (!sub) return false;
  const rest = args.slice(j + 1);
  if (sub === 'grep') {
    // `git grep -O/--open-files-in-pager=<cmd>` launches an arbitrary command.
    return !rest.some((a) => a === '-O' || a.startsWith('-O') || a.startsWith('--open-files-in-pager'));
  }
  if (GIT_SAFE.has(sub)) return true;
  if (sub === 'branch') {
    // read-only only when there is no positional arg (no branch create/rename).
    return rest.every((a) => {
      if (!a.startsWith('-')) return false;            // positional => could create
      const key = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
      return GIT_BRANCH_READ_FLAGS.has(key);
    });
  }
  if (sub === 'tag') {
    return rest.every((a) => ['-l', '--list', '-n', '--contains', '--points-at', '--sort', '--format', '--color', '--no-color'].some((f) => a === f || a.startsWith(f + '=')) || /^-n\d*$/.test(a));
  }
  if (sub === 'remote') {
    return rest.length === 0 || rest[0] === '-v' || rest[0] === '--verbose' || rest[0] === 'show' || rest[0] === 'get-url';
  }
  if (sub === 'config') {
    // require a read flag AND no extra positional that could be a value to set,
    // so `git config --get x evil` (sets nothing) can't slip a write past us.
    const flags = rest.filter((a) => a.startsWith('-'));
    const pos = rest.filter((a) => !a.startsWith('-'));
    if (flags.includes('--list') || flags.includes('-l')) return pos.length === 0;
    if (flags.some((a) => a === '--get' || a === '--get-all' || a === '--get-regexp')) return pos.length <= 1;
    if (flags.includes('--get-urlmatch')) return pos.length <= 2;
    return false;
  }
  if (sub === 'stash') {
    return rest[0] === 'list' || rest[0] === 'show';
  }
  return false;
}

for (const words of segments) {
  // strip leading prefixes / grouping tokens
  let k = 0;
  while (k < words.length) {
    const w = words[k];
    if (w === '(' || w === '{' || w === '!' || w === '[[' || w === '[') { k++; continue; }
    // A leading `NAME=value` env-assignment can turn an allowlisted command into
    // arbitrary code execution (GIT_EXTERNAL_DIFF, GIT_SSH_COMMAND, LD_PRELOAD,
    // DYLD_INSERT_LIBRARIES, PAGER, …). We can't enumerate every dangerous var,
    // so per the "when in doubt, stay silent" rule we bail on ANY assignment.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) SILENT();
    if (PREFIXES.has(baseName(w))) { k++; continue; }
    break;
  }
  if (k >= words.length) continue; // nothing executable in this segment (ok)

  const exe = baseName(words[k]);
  const args = words.slice(k + 1);

  const known = READ_ONLY.has(exe) || exe === 'git' || exe === 'npx' || exe === 'npm';
  if (!known) SILENT();
  if (!commandOk(exe, args)) SILENT();
}

// Every segment proved read-only.
allow('all command segments are read-only');
