'use strict';
// lastmile hooks: one script, one role per hook event. hooks.json starts it as
//   node -e "require(<plugin root>/hooks/lastmile.js).main('<role>')"
// Roles (hook ids, see hooks.metadata.json):
//   gate      PreToolUse    no new branch or pull request beside open work in the repository it targets
//   record    PostToolUse   stores each successful, unmasked run of a .lastmile.json command, and the local branches
//                           of a repository the first time a shell call runs in it (the gate counts any branch since)
//   stop      Stop          blocks a main-session turn once when the tree changed and those commands have not run since
//   session   SessionStart  injects the skill's core; proposes `lastmile init` where there is no .lastmile.json;
//                           stores the local branches of the repository it starts in
//   subagent  SubagentStart injects the same core into each subagent
//   prompt    UserPromptSubmit  counts turns, refreshes each configured repository's starting tree, and consumes
//             `lastmile status|reset|on|off|split ok|init|init confirm`
//   expand    UserPromptExpansion  carries out /lastmile:<action> when the user types it
// The gate also answers the model's control form `node <this file> control <action>`, which record then applies.
// Switches: LASTMILE_GATE=remind|off, LASTMILE_DISABLE=<ids>, LASTMILE_SUBAGENT_CREATE=allow.
// Standard library only. Every role exits 0; only the gate denies, and only once it has recognised a creation.

const fileSystem = require('node:fs');
const pathTools = require('node:path');

const PLUGIN_ROOT = pathTools.join(__dirname, '..');
const DEADLINE_MILLISECONDS = Number(process.env.LASTMILE_DEADLINE_MS || 10000); // well inside the 30 s hook timeout
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const CORE_CHARACTER_CAP = 9000; // under Claude Code's 10,000-character cap on hook output
const PRUNE_AFTER_DAYS = 14;
const PROMPT_REFRESH_MILLISECONDS = 8000; // fingerprints at a prompt, well inside the 30 s hook timeout
const CONTENT_HASH_MAX_BYTES = 1024 * 1024; // untracked files up to this size are hashed by content

function gateMode() {
  const setting = String(process.env.LASTMILE_GATE || '').trim().toLowerCase();
  return setting === 'off' || setting === 'remind' ? setting : 'on';
}

function disabledHooks() {
  return new Set(String(process.env.LASTMILE_DISABLE || '').split(',').map((name) => name.trim()).filter(Boolean));
}

function sleepMilliseconds(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

// ------------------------------------------------------------------ state

function stateDir() {
  const pluginData = String(process.env.CLAUDE_PLUGIN_DATA || '').trim();
  return pluginData || pathTools.join(require('node:os').tmpdir(), 'lastmile-state');
}

function sessionPath(sessionId, suffix) {
  return pathTools.join(stateDir(), 'sessions', String(sessionId || 'none').replace(/[^A-Za-z0-9_-]/g, '_') + suffix);
}

function loadState(sessionId) {
  try {
    const state = JSON.parse(fileSystem.readFileSync(sessionPath(sessionId, '.json'), 'utf8'));
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch (error) {
    return {};
  }
}

// Apply change(state) under a lock file. Without the lock, nothing is written.
function updateState(sessionId, change) {
  const stateFile = sessionPath(sessionId, '.json');
  const lockFile = sessionPath(sessionId, '.lock');
  fileSystem.mkdirSync(pathTools.dirname(stateFile), { recursive: true });
  const giveUpAt = Date.now() + 3000;
  for (;;) {
    try {
      fileSystem.closeSync(fileSystem.openSync(lockFile, 'wx'));
      break;
    } catch (error) {
      try {
        if (Date.now() - fileSystem.statSync(lockFile).mtimeMs > 15000) fileSystem.unlinkSync(lockFile); // left by a killed holder
      } catch (statError) { /* the holder just released it */ }
      if (Date.now() > giveUpAt) return loadState(sessionId);
      sleepMilliseconds(20);
    }
  }
  try {
    const state = loadState(sessionId);
    change(state);
    const stagingFile = `${stateFile}.${process.pid}.staging`;
    fileSystem.writeFileSync(stagingFile, JSON.stringify(state));
    let replaced = false;
    for (let attempt = 0; attempt < 50 && !replaced; attempt += 1) {
      try {
        fileSystem.renameSync(stagingFile, stateFile); // Windows refuses this while a reader holds the file open
        replaced = true;
      } catch (error) {
        sleepMilliseconds(20);
      }
    }
    if (!replaced) fileSystem.rmSync(stagingFile, { force: true });
    return state;
  } finally {
    fileSystem.rmSync(lockFile, { force: true });
  }
}

function logDecision(sessionId, event) {
  try {
    fileSystem.appendFileSync(sessionPath(sessionId, '.log.jsonl'), JSON.stringify({ recorded_at: new Date().toISOString(), ...event }) + '\n');
  } catch (error) { /* the log is a convenience */ }
}

// The turn a call belongs to: the prompt id when Claude Code sends one, else the counted turn.
function turnKey(hookPayload, state) {
  return String(hookPayload.prompt_id || `turn-${state.turn || 0}`);
}

function pruneOldSessions() {
  const cutoff = Date.now() - PRUNE_AFTER_DAYS * 86400000;
  const folder = pathTools.join(stateDir(), 'sessions');
  for (const name of safeList(folder)) {
    try {
      if (fileSystem.statSync(pathTools.join(folder, name)).mtimeMs < cutoff) fileSystem.rmSync(pathTools.join(folder, name), { force: true });
    } catch (error) { /* already gone */ }
  }
}

function safeList(folder) {
  try {
    return fileSystem.readdirSync(folder);
  } catch (error) {
    return [];
  }
}

// ------------------------------------------------------------------ git

function runCommand(program, commandArguments, options = {}) {
  const result = require('node:child_process').spawnSync(program, commandArguments, {
    cwd: options.workingDir || undefined, encoding: 'utf8', timeout: Math.max(options.timeoutMilliseconds || 5000, 100),
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const errorCode = result.error ? result.error.code : '';
  return { status: result.error ? -1 : result.status, output: result.stdout || '', errorText: result.stderr || '',
    missing: errorCode === 'ENOENT', timedOut: errorCode === 'ETIMEDOUT' };
}

function git(repo, gitArguments, timeoutMilliseconds) {
  return runCommand('git', ['-C', repo, ...gitArguments], { timeoutMilliseconds });
}

// One spelling per directory, as git prints it: a Windows 8.3 short name becomes the long name and a symbolic link its
// target, so paths from the payload and from git compare and key alike. A path that does not exist is kept as given.
function canonicalPath(directory) {
  try {
    return fileSystem.realpathSync.native(directory);
  } catch (error) {
    return directory;
  }
}

// The nearest ancestor holding .git, found without running git.
function repoRoot(directory) {
  let candidate = pathTools.resolve(directory || '.');
  for (;;) {
    if (fileSystem.existsSync(pathTools.join(candidate, '.git'))) return canonicalPath(candidate);
    const parent = pathTools.dirname(candidate);
    if (parent === candidate) return '';
    candidate = parent;
  }
}

// Plain --git-common-dir prints a path relative to the repository root on some versions (a main worktree's `.git`),
// and git before 2.31 echoes --path-format back as a line of output, so the answer is resolved here instead.
function commonDirFrom(repo, output) {
  const text = String(output).trim();
  return !text || text.includes('\n') || text.startsWith('-') ? '' : canonicalPath(pathTools.resolve(repo, text));
}

// Linked worktrees share refs, so branch state is keyed by the common git directory; '' outside a repository.
function commonGitDir(repo, timeoutMilliseconds) {
  const found = repo ? git(repo, ['rev-parse', '--git-common-dir'], timeoutMilliseconds) : { status: 1 };
  return found.status === 0 ? commonDirFrom(repo, found.output) : '';
}

// Local branches with their upstream and its state (`[gone]` once a configured upstream no longer exists); null on failure.
function branchRefs(repo, timeoutMilliseconds) {
  const listed = git(repo, ['for-each-ref', '--format=%(refname)%09%(upstream)%09%(upstream:track)', 'refs/heads/'], timeoutMilliseconds);
  if (listed.status !== 0) return null;
  return listed.output.split('\n').filter((line) => line.startsWith('refs/heads/')).map((line) => {
    const [refName, upstream, track] = line.replace(/\r$/, '').split('\t');
    return { name: refName.slice('refs/heads/'.length), upstream: upstream || '', track: track || '' };
  });
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// The stored baseline for a common directory, or null when there is none or it is not a list.
function storedBaseline(state, key) {
  const baseline = key ? plainObject(state.branch_baselines)[key] : null;
  return Array.isArray(baseline) ? baseline : null;
}

function cachedCommonDir(state, repo) {
  const key = plainObject(state.common_dirs)[repo];
  return typeof key === 'string' ? key : '';
}

// The first look at a repository in a session stores its local branches; any branch not in that list was made during
// the session, however it was made. The root's common directory is cached, so a later call asks git nothing.
// Bookkeeping only: a failure here never touches the tool call.
function takeBranchBaseline(sessionId, directory) {
  try {
    const repo = repoRoot(directory);
    if (!repo) return;
    const state = loadState(sessionId);
    const cached = cachedCommonDir(state, repo);
    if (storedBaseline(state, cached)) return;
    const key = cached || commonGitDir(repo, 3000);
    if (!key) return;
    const branches = storedBaseline(state, key) || branchRefs(repo, 3000)?.map((ref) => ref.name);
    if (!branches) return;
    updateState(sessionId, (latest) => {
      latest.branch_baselines = { ...plainObject(latest.branch_baselines), [key]: storedBaseline(latest, key) || branches };
      latest.common_dirs = { ...plainObject(latest.common_dirs), [repo]: key };
    });
  } catch (error) { /* see above */ }
}

// Local branches that exist now and were not there at the session's first look at this repository.
function sessionBranches(sessionId, repo, branchNames, timeoutMilliseconds) {
  const state = loadState(sessionId);
  const baseline = storedBaseline(state, cachedCommonDir(state, repo) || commonGitDir(repo, timeoutMilliseconds));
  return baseline ? branchNames.filter((branch) => !baseline.includes(branch)) : [];
}

// The commands in .lastmile.json: an array, null when there is no file, or an error message.
function configuredCommands(repo) {
  const configFile = pathTools.join(repo || '.', '.lastmile.json');
  if (!repo || !fileSystem.existsSync(configFile)) return null;
  try {
    const settings = JSON.parse(fileSystem.readFileSync(configFile, 'utf8'));
    const unknownKeys = Object.keys(settings).filter((key) => key !== 'test' && key !== 'artifact');
    const commands = ['test', 'artifact'].flatMap((key) => settings[key] || []);
    if (unknownKeys.length || !commands.every((entry) => typeof entry === 'string' && entry.trim())) {
      throw new Error('only "test" and "artifact", each a list of command strings');
    }
    return commands.map(normalise);
  } catch (error) {
    return `.lastmile.json is not valid: ${error.message}`;
  }
}

function normalise(commandText) {
  try {
    return splitStages(commandText, '.', false).map((stage) => stage.words.join(' ')).join(' ');
  } catch (error) {
    return commandText.trim().split(/\s+/).join(' ');
  }
}

// What git tracks and stages, plus untracked files that are not ignored. `.claude/` is left out:
// planning commands (ECC's /plan, /prp-*) write there, and that is not a change to the work.
const FINGERPRINT_SCOPE = ['--', '.', ':(exclude).claude'];

function fingerprint(repo, timeoutMilliseconds = 20000) {
  const status = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', ...FINGERPRINT_SCOPE], timeoutMilliseconds);
  if (status.status !== 0) return null;
  const digest = require('node:crypto').createHash('sha256');
  digest.update(git(repo, ['rev-parse', '-q', '--verify', 'HEAD']).output + status.output);
  const diff = git(repo, ['diff', '--binary', 'HEAD', ...FINGERPRINT_SCOPE], timeoutMilliseconds);
  if (diff.status !== 0 && diff.status !== 128) return null; // 128: no commit yet
  digest.update(diff.output);
  for (const entry of status.output.split('\0')) {
    if (!entry.startsWith('?? ')) continue;
    try {
      const untrackedFile = pathTools.join(repo, entry.slice(3));
      const fileInfo = fileSystem.statSync(untrackedFile);
      digest.update(entry);
      digest.update(fileInfo.size <= CONTENT_HASH_MAX_BYTES ? fileSystem.readFileSync(untrackedFile) : `${fileInfo.size}${fileInfo.mtimeMs}`);
    } catch (error) { /* removed meanwhile */ }
  }
  return digest.digest('hex');
}

// ------------------------------------------------------------------ shell parsing

const WRAPPERS = new Set(['sudo', 'env', 'command', 'builtin', 'exec', 'nice', 'nohup', 'time', 'timeout', 'stdbuf', 'xargs']);
const CHANGE_DIR = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd']);
const FORGE_TOOLS = new Set(['git', 'gh', 'glab']);
// Bash words that open a compound command; the command after them is a stage of its own.
const RESERVED_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '}', '!']);
const PRECHECK_TOOL = /(?:^|[\s;&|(`'"$=])(?:[^\s;&|'"]*[\\/])?(?:git|gh|glab)(?:\.exe)?(?=[\s'"])/i;
const PRECHECK_VERB = /\b(?:switch|checkout|branch|worktree|stash|create|develop|api)\b/;
const MCP_CREATE = /^mcp__.+__(create_branch|create_pull_request\w*|create_merge_request)$/;

class ParseFailure extends Error {}

// Words and separators. Handles single, double and ANSI-C quotes, backslash and backtick escapes,
// here-documents (bodies dropped), PowerShell here-strings and block comments, comments, arithmetic
// and redirections (dropped). Command substitutions inside double quotes are kept in
// tokens.substitutions for splitStages to read as commands of their own.
function tokenize(commandText, powershell) {
  const tokens = [];
  tokens.substitutions = [];
  let word = '';
  let inWord = false;
  let position = 0;
  const finishWord = () => {
    if (inWord) tokens.push({ word });
    word = '';
    inWord = false;
  };
  const pendingHeredocs = [];
  while (position < commandText.length) {
    const char = commandText[position];
    const pair = commandText.slice(position, position + 2);
    if (powershell && !inWord && (pair === "@'" || pair === '@"') && commandText[position + 2] === '\n') {
      const closing = commandText.indexOf(`\n${pair[1]}@`, position + 3);
      if (closing < 0) throw new ParseFailure('unterminated here-string');
      word = commandText.slice(position + 3, closing);
      inWord = true;
      position = closing + 3;
    } else if (powershell && pair === '<#') {
      const closing = commandText.indexOf('#>', position + 2);
      position = closing < 0 ? commandText.length : closing + 2;
    } else if (!powershell && commandText.startsWith('$((', position)) {
      const closing = commandText.indexOf('))', position + 3);
      if (closing < 0) throw new ParseFailure('unterminated arithmetic');
      word += '0';
      inWord = true;
      position = closing + 2;
    } else if (char === ' ' || char === '\t' || char === '\r') {
      finishWord();
      position += 1;
    } else if (char === '\n') {
      finishWord();
      tokens.push({ separator: ';' });
      position += 1;
      for (const delimiter of pendingHeredocs.splice(0)) position = skipHeredocBody(commandText, position, delimiter);
    } else if (char === '#' && !inWord) {
      while (position < commandText.length && commandText[position] !== '\n') position += 1;
    } else if (pair === '&&' || pair === '||') {
      finishWord();
      tokens.push({ separator: pair });
      position += 2;
    } else if (';|&()'.includes(char) || (char === '`' && !powershell) || (powershell && (char === '{' || char === '}'))) {
      finishWord();
      tokens.push({ separator: char });
      position += 1;
    } else if (char === '<' && commandText[position + 1] === '<' && commandText[position + 2] !== '<' && !powershell) {
      finishWord();
      const heredoc = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(commandText.slice(position));
      if (!heredoc) throw new ParseFailure('unreadable here-document');
      pendingHeredocs.push({ delimiter: heredoc[2], indented: heredoc[0].startsWith('<<-') });
      position += heredoc[0].length;
    } else if (char === '>' || char === '<') {
      if (inWord && /^\d+$/.test(word)) inWord = false; // the file descriptor of `2>&1`
      if (inWord) finishWord();
      word = '';
      position += 1;
      while ('<>&|'.includes(commandText[position] || 'x')) position += 1; // also the here-string `<<<`
      while (commandText[position] === ' ' || commandText[position] === '\t') position += 1;
      const target = readWord(commandText, position, powershell, tokens.substitutions); // the redirect target is dropped
      position = target.end;
    } else {
      const piece = readPiece(commandText, position, powershell, tokens.substitutions);
      word += piece.text;
      inWord = true;
      position = piece.end;
    }
  }
  if (pendingHeredocs.length) throw new ParseFailure('unterminated here-document');
  finishWord();
  return tokens;
}

function skipHeredocBody(commandText, position, heredoc) {
  let lineStart = position;
  while (lineStart < commandText.length) {
    const lineEnd = commandText.indexOf('\n', lineStart);
    const line = commandText.slice(lineStart, lineEnd < 0 ? commandText.length : lineEnd).replace(/\r$/, '');
    const next = lineEnd < 0 ? commandText.length : lineEnd + 1;
    if ((heredoc.indented ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) return next;
    lineStart = next;
  }
  throw new ParseFailure('unterminated here-document');
}

function readWord(commandText, start, powershell, substitutions) {
  let position = start;
  let text = '';
  while (position < commandText.length && !/[\s;&|()<>]/.test(commandText[position])) {
    const piece = readPiece(commandText, position, powershell, substitutions);
    text += piece.text;
    position = piece.end;
  }
  return { text, end: position };
}

// One quoted string, one escaped character, or one plain character.
function readPiece(commandText, position, powershell, substitutions) {
  const char = commandText[position];
  const escapeChar = powershell ? '`' : '\\';
  if (char === "'" || (char === '$' && commandText[position + 1] === "'" && !powershell)) {
    const ansi = char === '$';
    let text = '';
    let cursor = position + (ansi ? 2 : 1);
    for (;;) {
      if (cursor >= commandText.length) throw new ParseFailure('unterminated single quote');
      const current = commandText[cursor];
      if (ansi && current === '\\') {
        text += commandText[cursor + 1] || '';
        cursor += 2;
      } else if (current === "'" && powershell && commandText[cursor + 1] === "'") {
        text += "'";
        cursor += 2;
      } else if (current === "'") {
        return { text, end: cursor + 1 };
      } else {
        text += current;
        cursor += 1;
      }
    }
  }
  if (char === '"') {
    let text = '';
    let cursor = position + 1;
    for (;;) {
      if (cursor >= commandText.length) throw new ParseFailure('unterminated double quote');
      const current = commandText[cursor];
      if (current === escapeChar && cursor + 1 < commandText.length) {
        const escaped = commandText[cursor + 1];
        text += powershell || '"\\$`\n'.includes(escaped) ? escaped : current + escaped;
        cursor += 2;
      } else if (current === '"' && powershell && commandText[cursor + 1] === '"') {
        text += '"';
        cursor += 2;
      } else if (!powershell && (commandText.startsWith('$(', cursor) || current === '`') && substitutionCloses(commandText, cursor)) {
        const inner = substitutionEnd(commandText, cursor);
        substitutions.push(commandText.slice(inner.start, inner.end));
        text += commandText.slice(cursor, inner.close);
        cursor = inner.close;
      } else if (current === '"') {
        return { text, end: cursor + 1 };
      } else {
        text += current;
        cursor += 1;
      }
    }
  }
  if (char === escapeChar && position + 1 < commandText.length) {
    return { text: commandText[position + 1] === '\n' ? '' : commandText[position + 1], end: position + 2 };
  }
  return { text: char, end: position + 1 };
}

// An unclosed `$(` or backtick inside double quotes is plain text, so the command around it still parses.
function substitutionCloses(commandText, start) {
  try {
    return Boolean(substitutionEnd(commandText, start));
  } catch (error) {
    return false;
  }
}

// The body of a `$(...)` (nesting counted) or `` `...` `` starting at `start`, and where it closes.
function substitutionEnd(commandText, start) {
  if (commandText[start] === '`') {
    const closing = commandText.indexOf('`', start + 1);
    if (closing < 0) throw new ParseFailure('unterminated backtick');
    return { start: start + 1, end: closing, close: closing + 1 };
  }
  let depth = 0;
  for (let cursor = start + 1; cursor < commandText.length; cursor += 1) {
    if (commandText[cursor] === '(') depth += 1;
    if (commandText[cursor] === ')' && --depth === 0) return { start: start + 2, end: cursor, close: cursor + 1 };
  }
  throw new ParseFailure('unterminated command substitution');
}

function programName(word) {
  const name = String(word).split(/[\\/]/).pop().toLowerCase();
  return name.endsWith('.exe') ? name.slice(0, -4) : name;
}

function expandVariables(text) {
  const home = require('node:os').homedir();
  return text
    .replace(/\$env:(\w+)/gi, (whole, name) => process.env[name] ?? whole)
    .replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced, bare) => process.env[braced || bare] ?? whole)
    .replace(/^~(?=$|[\\/])/, home);
}

// Simple commands with their directory, the separators around them and their environment prefix.
function splitStages(commandText, workingDir, powershell, depth = 0) {
  const stages = [];
  let current = [];
  let before = '';
  let directory = workingDir;
  let environment = {};
  const tokenized = tokenize(commandText, powershell);
  const tokens = [...tokenized, { separator: '' }];
  for (const token of tokens) {
    if (token.word !== undefined) {
      current.push(token.word);
      continue;
    }
    let words = current;
    while (words.length && !powershell && RESERVED_WORDS.has(words[0])) words = words.slice(1);
    while (words.length && /^(?:\$env:)?[A-Za-z_]\w*=/i.test(words[0])) {
      const assignment = words.shift();
      const equals = assignment.indexOf('=');
      environment[assignment.slice(0, equals).split(':').pop().toUpperCase()] = assignment.slice(equals + 1);
    }
    if (words.length && WRAPPERS.has(programName(words[0]))) {
      const position = words.findIndex((word) => FORGE_TOOLS.has(programName(word)) || SHELLS.has(programName(word)));
      words = position >= 0 ? words.slice(position) : [];
    }
    if (words.length) {
      const name = programName(words[0]);
      if (CHANGE_DIR.has(name) && words[1] && !words[1].startsWith('-')) {
        directory = pathTools.resolve(directory, expandVariables(words[1]));
      } else if (SHELLS.has(name) && depth < 3) {
        const flagAt = words.findIndex((word, index) => index > 0 && /^(?:-[a-z]*c[a-z]*|-command|\/c)$/i.test(word));
        if (flagAt > 0 && words[flagAt + 1] !== undefined) {
          stages.push(...splitStages(words[flagAt + 1], directory, name === 'pwsh' || name === 'powershell', depth + 1));
        }
      }
      stages.push({ words, directory, before, after: token.separator, environment: { ...environment }, nested: depth > 0 });
      if (!powershell) environment = {}; // a bash prefix applies to one command; PowerShell's $env: lasts
    }
    current = [];
    before = token.separator;
  }
  for (const substitution of depth < 3 ? tokenized.substitutions : []) {
    try {
      stages.push(...splitStages(substitution, directory, powershell, depth + 1));
    } catch (error) {
      if (!(error instanceof ParseFailure)) throw error; // an unreadable substitution hides nothing around it
    }
  }
  return stages;
}

// ------------------------------------------------------------------ recognising creations

const BRANCH_READ_ONLY_LONG = new Set(['--delete', '--move', '--list', '--all', '--remotes', '--show-current', '--contains',
  '--no-contains', '--merged', '--no-merged', '--verbose', '--set-upstream-to', '--unset-upstream', '--edit-description',
  '--points-at', '--format', '--sort', '--column', '--help']);

// The branch a git subcommand would create ("?" when unnamed), else ''.
function createdBranch(subcommand, subArguments) {
  const createLetters = { switch: 'cC', checkout: 'bB' }[subcommand];
  if (createLetters) {
    for (let index = 0; index < subArguments.length; index += 1) {
      const argument = subArguments[index];
      if (['--create', '--force-create', '--orphan'].includes(argument) || new RegExp(`^-[a-zA-Z]*[${createLetters}]$`).test(argument)) {
        return subArguments[index + 1] || '?';
      }
      if (new RegExp(`^-[${createLetters}].`).test(argument)) return argument.slice(2);
      if (/^--(?:force-)?create=|^--orphan=/.test(argument)) return argument.split('=').slice(1).join('=');
    }
    return '';
  }
  const positional = subArguments.filter((argument) => !argument.startsWith('-'));
  const shortFlags = subArguments.filter((argument) => /^-[a-zA-Z]/.test(argument)).map((argument) => argument.slice(1)).join('');
  const longFlags = new Set(subArguments.filter((argument) => argument.startsWith('--')).map((argument) => argument.split('=')[0]));
  if (subcommand === 'branch') {
    if (/[dDmMlarvuh]/.test(shortFlags) || [...longFlags].some((flag) => BRANCH_READ_ONLY_LONG.has(flag))) return '';
    if (/[cC]/.test(shortFlags) || longFlags.has('--copy')) return positional[positional.length - 1] || '?';
    return positional[0] || '';
  }
  if (subcommand === 'worktree' && subArguments[0] === 'add') {
    const branchFlag = subArguments.findIndex((argument) => ['-b', '-B', '--orphan'].includes(argument));
    if (branchFlag >= 0) return subArguments[branchFlag + 1] || '?';
    if (subArguments.includes('--detach') || subArguments.includes('-d') || positional.length !== 2) return '';
    return pathTools.basename(positional[1]); // `worktree add <path>` alone makes a branch named after it
  }
  if (subcommand === 'stash' && subArguments[0] === 'branch') return subArguments[1] || '?';
  return '';
}

// A merge request is a pull request here: the same rules apply to both, including the current-branch exemption.
function creationsIn(stage) {
  const splitRequested = 'LASTMILE_SPLIT' in stage.environment;
  return creationsOf(stage).map((creation) => ({ ...creation, splitRequested }));
}

function creationsOf(stage) {
  const words = stage.words;
  const name = programName(words[0]);
  if (name === 'git') {
    let directory = stage.directory;
    let position = 1;
    while (position < words.length && words[position].startsWith('-')) {
      if (['-C', '-c', '--git-dir', '--work-tree'].includes(words[position]) && position + 1 < words.length) {
        if (words[position] === '-C') directory = pathTools.resolve(directory, expandVariables(words[position + 1]));
        position += 1;
      }
      position += 1;
    }
    const branchName = position < words.length ? createdBranch(words[position].toLowerCase(), words.slice(position + 1)) : '';
    return branchName ? [{ kind: 'branch', directory, repoSlug: '', branchName }] : [];
  }
  const repoFlag = words.findIndex((word) => word === '-R' || word === '--repo');
  const repoJoined = words.map((word) => /^(?:-R|--repo)=(.+)$/.exec(word)).find(Boolean);
  const repoSlug = repoJoined ? repoJoined[1] : repoFlag >= 0 && words[repoFlag + 1] ? words[repoFlag + 1] : '';
  const plainWords = words.slice(1).filter((word) => !word.startsWith('-')).map((word) => word.toLowerCase());
  const leading = plainWords.slice(0, 2).join(' ');
  // An issue is never gated: it is the record work starts from, and the branch is where new work starts.
  if (name === 'glab' && leading === 'mr create') {
    return [{ kind: 'pull request', directory: stage.directory, repoSlug, forge: repoSlug ? 'gitlab' : '', branchName: '?' }];
  }
  if (name !== 'gh') return [];
  const ghKinds = { 'pr create': 'pull request', 'issue develop': 'branch' };
  if (ghKinds[leading]) return [{ kind: ghKinds[leading], directory: stage.directory, repoSlug, branchName: '?' }];
  if (plainWords[0] === 'api') {
    const joined = words.join(' ');
    const methodGiven = /(?:-X|--method)[\s=]*(\w+)/i.exec(joined);
    const posts = methodGiven ? methodGiven[1].toUpperCase() === 'POST' : /\s(?:-f|-F|--field|--raw-field|--input)[\s=]/.test(joined);
    const endpoint = /repos\/[^/\s]+\/[^/\s?]+\/(pulls|git\/refs)\/?(?:\s|$|\?)/.exec(joined);
    if (posts && endpoint) {
      return [{ kind: endpoint[1] === 'pulls' ? 'pull request' : 'branch', directory: stage.directory, repoSlug, branchName: '?' }];
    }
    const mutation = /\bgraphql\b/.test(joined) && /\bcreate(PullRequest|Ref)\b/.exec(joined);
    if (mutation) {
      return [{ kind: mutation[1] === 'PullRequest' ? 'pull request' : 'branch', directory: stage.directory, repoSlug, branchName: '?' }];
    }
  }
  return [];
}

// A URL-encoded GitLab project path as a path; a stray % is kept as written.
function decodedPath(text) {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    return text;
  }
}

// Every creation the call makes. Anything that cannot be parsed creates nothing the gate can see.
function recognise(hookPayload) {
  const toolName = String(hookPayload.tool_name || '');
  const toolInput = hookPayload.tool_input || {};
  const cwd = String(hookPayload.cwd || process.cwd());
  const mcpMatch = MCP_CREATE.exec(toolName);
  if (mcpMatch) {
    // GitLab's tools name the project by project_id (a URL-encoded path or a numeric ID), GitHub's by owner and repo.
    const projectId = String(toolInput.project_id ?? '');
    // Only GitLab's tools are named create_merge_request, and they ignore owner and repo.
    const githubSlug = mcpMatch[1] !== 'create_merge_request' && toolInput.owner && toolInput.repo ? `${toolInput.owner}/${toolInput.repo}` : '';
    const repoSlug = projectId ? decodedPath(projectId) : githubSlug;
    // Both namings at once would let the one the tool ignores choose which repository is read.
    const forge = projectId && githubSlug ? 'ambiguous' : projectId ? 'gitlab' : '';
    const kind = mcpMatch[1] === 'create_branch' ? 'branch' : 'pull request';
    const sourceBranch = String(toolInput.source_branch || toolInput.head || '').split(':').pop(); // GitHub's head may be owner:branch
    return [{ kind, directory: cwd, repoSlug, forge, branchName: '?', sourceBranch, splitRequested: false }];
  }
  const commandText = toolName === 'Bash' || toolName === 'PowerShell' ? String(toolInput.command || '') : '';
  if (!PRECHECK_TOOL.test(commandText) || !PRECHECK_VERB.test(commandText)) return [];
  try {
    return splitStages(commandText, cwd, toolName === 'PowerShell').flatMap(creationsIn);
  } catch (error) {
    if (error instanceof ParseFailure) return [];
    throw error;
  }
}

// ------------------------------------------------------------------ the gate

// The forge CLI to run: the real one, or a test double named by LASTMILE_GH / LASTMILE_GLAB.
function forgeProgram(realName, overrideVariable) {
  const fake = String(process.env[overrideVariable] || '');
  if (!fake) return { program: realName, prefix: [] };
  return fake.endsWith('.js') ? { program: process.execPath, prefix: [fake] } : { program: fake, prefix: [] };
}

function remoteHost(remoteUrl) {
  const found = /^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)/.exec(remoteUrl) || /^(?:[^@/]+@)?([^:/]+):/.exec(remoteUrl);
  return found ? found[1] : '';
}

function parsedList(listed) {
  try {
    const parsed = listed.status === 0 ? JSON.parse(listed.output) : null;
    return Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    return null;
  }
}

// The first line of a tool's own error, trimmed, with anything shaped like a token removed.
function firstErrorLine(errorText) {
  const line = String(errorText).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((text) => text.trim()).find(Boolean) || '';
  return line.replace(/\b(?:gh[opsu]_|github_pat_|glpat-)[\w-]+|\b[\w-]{32,}\b/g, '[hidden]').slice(0, 200);
}

// Why a forge read failed, in plain words, with the fix that matches the cause: short lines, one fact each.
function readFailure(listed, tool, signIn) {
  if (listed.missing) {
    return [`${tool} was not found.`, `Fix: install ${tool}. If it is installed, start Claude Code from a new terminal:`,
      '     a terminal opened before the install does not see it.'];
  }
  if (listed.timedOut) return [`${tool} did not answer in time.`, 'Fix: check the network, then try again.'];
  const said = firstErrorLine(listed.errorText);
  if (listed.status !== 0 && said && /auth|log ?in|token|credential|401|403/i.test(said)) {
    return [`${tool} is not signed in. It said:`, `  "${said}"`, `Fix: sign in with \`${signIn}\`, then try again.`];
  }
  if (listed.status !== 0) {
    return [`${tool} failed. It said:`, `  "${said || `exit code ${listed.status}`}"`, 'Fix: deal with what it reports, then try again.'];
  }
  return [`${tool} answered with something lastmile could not read.`];
}

const TITLE_CAP = 48; // a list line stays on one line in a narrow terminal

function cutTitle(title) {
  const text = String(title || '').trim();
  return text.length > TITLE_CAP ? `${text.slice(0, TITLE_CAP - 1).trimEnd()}…` : text;
}

// Refusals as short labelled sections, separated by blank lines.
function sections(...parts) {
  return parts.filter(Boolean).join('\n\n');
}

function forgeAnswer(listed, tool, signIn, label, toRequest) {
  const requests = parsedList(listed);
  return { label, requests: requests && requests.map(toRequest), cause: requests ? '' : readFailure(listed, tool, signIn) };
}

// Your open pull requests on GitHub: `gh pr list --author @me --state open`.
function listGitHub(creation, repo, remaining) {
  const { program, prefix } = forgeProgram('gh', 'LASTMILE_GH');
  const ghArguments = [...prefix, 'pr', 'list', '--author', '@me', '--state', 'open', '--json', 'number,headRefName,title', '--limit', '100'];
  if (creation.repoSlug) ghArguments.push('--repo', creation.repoSlug);
  const listed = runCommand(program, ghArguments, { workingDir: repo, timeoutMilliseconds: Math.min(8000, remaining() - 1000) });
  return forgeAnswer(listed, 'gh', 'gh auth login', 'pull requests', (pullRequest) =>
    ({ branch: pullRequest.headRefName, reference: `PR #${pullRequest.number}`, title: pullRequest.title }));
}

// Your open merge requests on GitLab, for the project the creation names (its path encoded, or its numeric ID), else
// the one glab finds from the working directory:
// `glab api -X GET projects/:fullpath/merge_requests -f state=opened -f scope=created_by_me -f per_page=100`.
// Either way glab takes the host from the working directory's repository, else its default (glab api --help).
function listGitLab(creation, repo, host, remaining) {
  const { program, prefix } = forgeProgram('glab', 'LASTMILE_GLAB');
  const project = creation.repoSlug ? encodeURIComponent(creation.repoSlug) : ':fullpath';
  const glabArguments = [...prefix, 'api', '-X', 'GET', `projects/${project}/merge_requests`,
    '-f', 'state=opened', '-f', 'scope=created_by_me', '-f', 'per_page=100'];
  const listed = runCommand(program, glabArguments, { workingDir: repo, timeoutMilliseconds: Math.min(8000, remaining() - 1000) });
  return forgeAnswer(listed, 'glab', host ? `glab auth login --hostname ${host}` : 'glab auth login', 'merge requests', (mergeRequest) =>
    ({ branch: mergeRequest.source_branch, reference: `MR !${mergeRequest.iid}`, title: mergeRequest.title }));
}

// A remote URL, scp-style address or repository name as `host/path` (or the path alone), lower case, without `.git`.
function repoLocation(text) {
  const lower = String(text).toLowerCase();
  const location = /^[a-z+]+:\/\//.test(lower) ? lower.replace(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?/, '$1')
    : lower.replace(/^(?:[^@/]+@)?([^:/]+):/, '$1/');
  return location.replace(/(?:\.git)?\/*$/, '');
}

// Whether origin is the repository a creation names: `owner/name`, `group/subgroup/name`, `host/owner/name` or a URL.
function originNames(originUrl, target) {
  return `/${repoLocation(originUrl)}`.endsWith(`/${repoLocation(target)}`);
}

// Open pull or merge requests of yours (one forge call), plus the unpushed commits of the current branch and of
// each branch made this session, and the line to show when the forge could not be read.
function openWork(creation, repo, startedAt, sessionId = '') {
  const remaining = () => DEADLINE_MILLISECONDS - (Date.now() - startedAt);
  const items = [];
  let unread = null;
  if (creation.forge === 'ambiguous') {
    return { items, unread: { label: 'pull or merge requests', cause: ['The call names a GitLab project_id and a GitHub owner and repo.',
      'Fix: name the repository one way, then try again.'] } };
  }
  const currentBranch = repo ? git(repo, ['symbolic-ref', '-q', '--short', 'HEAD'], remaining()).output.trim() : '';
  const originUrl = repo ? git(repo, ['remote', 'get-url', 'origin'], remaining()).output.trim().toLowerCase() : '';
  // One forge call per command. A creation that names its repository is read from the forge that named it: GitLab
  // for a GitLab tool's project or `glab -R`, GitHub otherwise. Else GitLab through glab when origin names a host
  // other than github.com or its subdomains (a dotted host name), and GitHub through gh otherwise. No call at all with
  // no origin or a local-path origin. A read that fails denies: open work it cannot see is not taken to be none.
  const host = remoteHost(originUrl);
  const localOrigin = !originUrl || /^(?:file:|[a-z]:[\\/]|\/|\.{1,2}[\\/]|\\\\)/.test(originUrl);
  const originOnGitHub = !host.includes('.') || /(^|\.)github\.com$/.test(host);
  const onGitHub = creation.forge !== 'gitlab' && (Boolean(creation.repoSlug) || originOnGitHub);
  let listed = { requests: [] };
  if (creation.repoSlug || !localOrigin) {
    listed = onGitHub ? listGitHub(creation, repo, remaining) : listGitLab(creation, repo, originOnGitHub ? '' : host, remaining);
  }
  if (!listed.requests) unread = { label: listed.label, cause: listed.cause };
  // A pull request is its source branch's own: the one the tool input names, else the current branch.
  const source = creation.kind === 'pull request' ? creation.sourceBranch || '' : '';
  const ownRequest = (branch) => creation.kind === 'pull request' && branch === (source || currentBranch);
  for (const request of listed.requests || []) {
    if (ownRequest(request.branch)) continue;
    items.push({ branch: request.branch, line: `${request.branch} (${request.reference}: ${cutTitle(request.title)})` });
  }
  // Local evidence counts only for the working directory's own repository.
  // shortcut: a numeric GitLab project ID is taken to be this repository, because telling it apart needs a second
  // forge call; upgrade to a project lookup if numeric IDs from another project are denied for local commits.
  const sameRepo = !creation.repoSlug || /^\d+$/.test(creation.repoSlug) || originNames(originUrl, creation.repoSlug);
  const defaultRef = repo ? git(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], remaining()).output.trim() : '';
  const refs = sameRepo && repo ? branchRefs(repo, remaining()) : [];
  const local = new Map((refs || []).map((ref) => [ref.name, ref]));
  const defaultBranch = defaultRef.split('/').slice(1).join('/') || (!local.has('main') && local.has('master') ? 'master' : 'main');
  const hasRemote = sameRepo && git(repo, ['remote'], remaining()).output.trim() !== '';
  // Unpushed: past its upstream; with no upstream, on no remote branch; with no remote, not on the default branch.
  // A configured upstream that is gone was pushed once (squash-merged and pruned), so it counts nothing. Only commits
  // of the branch's own count: none reachable from HEAD or from the request's source branch.
  const unpushed = (branch) => {
    // The branch listing failed: count the current branch from its own upstream or the remotes, as a listing-free read can.
    if (!refs && branch === currentBranch) {
      const hasUpstream = git(repo, ['rev-parse', '-q', '--verify', '@{upstream}'], remaining()).status === 0;
      const range = hasUpstream ? ['@{upstream}..HEAD'] : hasRemote ? ['HEAD', '--not', '--remotes'] : [`${defaultBranch}..HEAD`];
      return Number(git(repo, ['rev-list', '--count', ...range], remaining()).output.trim()) || 0;
    }
    const ref = local.get(branch);
    if (!ref || ref.track === '[gone]') return 0;
    let base = [];
    if (ref.upstream) base = [ref.upstream];
    else if (hasRemote) base = ['--remotes'];
    else if (local.has(defaultBranch)) base = [`refs/heads/${defaultBranch}`];
    else return 0;
    if (branch !== currentBranch) base.push('HEAD');
    if (source && source !== branch && local.has(source)) base.push(`refs/heads/${source}`);
    return Number(git(repo, ['rev-list', '--count', `refs/heads/${branch}`, '--not', ...base, '--'], remaining()).output.trim()) || 0;
  };
  const addUnpushed = (branch, why) => {
    const ahead = items.some((item) => item.branch === branch) ? 0 : unpushed(branch);
    if (ahead > 0) items.push({ branch, line: `${branch} (${why}, ${ahead} unpushed commit${ahead === 1 ? '' : 's'})` });
  };
  if (currentBranch && !ownRequest(currentBranch) && currentBranch !== defaultBranch) addUnpushed(currentBranch, 'current branch');
  for (const branch of local.size ? sessionBranches(sessionId, repo, [...local.keys()], remaining()) : []) {
    if (remaining() < 100) break; // out of time: what was counted so far stands
    if (!ownRequest(branch) && branch !== defaultBranch) addUnpushed(branch, 'created this session');
  }
  return { items, unread };
}

// The path of a worktree other than `repo` that has the branch checked out, where `git switch` would refuse it; else ''.
function otherWorktreeHolding(repo, branch, timeoutMilliseconds) {
  let worktree = '';
  for (const line of git(repo, ['worktree', 'list', '--porcelain'], timeoutMilliseconds).output.split('\n').map((text) => text.replace(/\r$/, ''))) {
    if (line.startsWith('worktree ')) worktree = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return samePath(worktree, repo) ? '' : pathTools.resolve(worktree);
  }
  return '';
}

function preToolAnswer(decision, reason) {
  if (gateMode() === 'remind') return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reason } };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } };
}

// ------------------------------------------------------------------ the model's control form
// `node "<plugin root>/hooks/lastmile.js" control <action>`, sent as the whole command. The script only prints a
// note; the gate decides, and the record hook applies the action for that one confirmed call.

const CONTROL_EXACT = /^\s*node(?:\.exe)?\s+(?:"([^"$`]+)"|'([^']+)'|([^\s"'$`;&|<>()]+))\s+control\s+([A-Za-z-]+)\s*$/;
const CONTROL_MENTION = /lastmile\.js\b[\s\S]*\bcontrol\b/;
// Claude Code can show a permission prompt in these modes (permission-modes docs); in any other, an ask never reaches the user.
const PROMPTING_MODES = new Set(['default', 'acceptEdits', 'plan', 'auto']);
const USER_COMMAND = { off: '/lastmile:off (or type: lastmile off)', split: '/lastmile:split (or type: lastmile split ok)',
  'init-confirm': '/lastmile:init-confirm (or type: lastmile init confirm)' };

function samePath(first, second) {
  const normal = (text) => canonicalPath(pathTools.resolve(text)).replace(/\\/g, '/');
  return process.platform === 'win32' ? normal(first).toLowerCase() === normal(second).toLowerCase() : normal(first) === normal(second);
}

// null when the call is no control form; {exact: false} for a mention that is not the whole, plain command.
function controlCall(hookPayload) {
  const toolName = String(hookPayload.tool_name || '');
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return null;
  const commandText = String((hookPayload.tool_input || {}).command || '');
  if (!CONTROL_MENTION.test(commandText)) return null;
  const found = CONTROL_EXACT.exec(commandText);
  const scriptPath = found ? found[1] || found[2] || found[3] : '';
  if (!found || !samePath(scriptPath, __filename)) return { exact: false };
  return { exact: true, action: found[4].toLowerCase() };
}

const VALID_CONTROL = 'Valid actions: status, init, on (sent at once); off, split, init-confirm (the user confirms each).';

function controlAnswer(control, hookPayload, sessionId) {
  const action = control.action;
  if (![...READ_ONLY_ACTIONS, ...LOOSENING_ACTIONS].includes(action)) {
    return preToolAnswer('deny', sections(`Not done: lastmile has no action "${action}".`,
      'Valid actions:\n  status, init, on          sent at once\n  off, split, init-confirm  the user confirms each',
      'For Claude:\n  Pick the one the user asked for, or ask them which they mean.'));
  }
  const callId = String(hookPayload.tool_use_id || '');
  if (!callId) return preToolAnswer('deny', sections(`Not done: lastmile ${action}`, 'Why: this call has no tool_use_id,\nso lastmile cannot tie the action to it.'));
  const loosening = LOOSENING_ACTIONS.includes(action);
  if (loosening && hookPayload.agent_id) {
    logDecision(sessionId, { decision: 'deny-subagent-control', action });
    return preToolAnswer('deny', sections(`Not done: lastmile ${action}`, 'Why: a subagent cannot send it, and has no override.',
      'For the subagent:\n  Report to your caller what you wanted and why.'));
  }
  const mode = String(hookPayload.permission_mode || '');
  if (loosening && !PROMPTING_MODES.has(mode)) {
    logDecision(sessionId, { decision: 'deny-no-prompt', action, mode });
    return preToolAnswer('deny', sections(`Not done: lastmile ${action}`,
      `Why: in permission mode "${mode || 'unknown'}" Claude Code cannot ask the user to confirm,\n`
      + `so lastmile takes ${action} only from the user.`,
      `For Claude:\n  Tell the user they can type ${USER_COMMAND[action]}.`));
  }
  const state = loadState(sessionId);
  if (action === 'init-confirm' && !state.pending_init) {
    return preToolAnswer('deny', sections('Not done: lastmile init-confirm', 'Why: nothing has been previewed to write.',
      'For Claude:\n  Send lastmile control init first and show the user the preview.\n  Confirm only if they ask for it.'));
  }
  updateState(sessionId, (latest) => { latest.control_calls = { ...(latest.control_calls || {}), [callId]: action }; });
  logDecision(sessionId, { decision: loosening ? 'ask-control' : 'allow-control', action });
  if (!loosening) return preToolAnswer('allow', `lastmile ${action}`);
  const question = {
    off: 'lastmile: switch lastmile OFF for this session?',
    split: 'lastmile: let one new branch or pull request through beside open work?\n'
      + `Repository: ${state.last_denied || 'any repository'}`,
    'init-confirm': `lastmile: write this file exactly as previewed?\nFile: ${state.pending_init?.path}`,
  }[action];
  return preToolAnswer('ask', sections(question, 'Approve only if you asked for it.'));
}

// The user-only slash commands are never the model's to run, even when the user's message names them.
function skillAnswer(hookPayload) {
  const toolInput = hookPayload.tool_input || {};
  const named = /^\/?lastmile:(off|split|init-confirm)$/.exec(String(toolInput.skill || toolInput.command || toolInput.name || '').trim());
  if (!named) return null;
  return preToolAnswer('deny', sections(`Not done: /lastmile:${named[1]} is the user's own command.`,
    `For Claude:\n  Ask the user whether they want it. They can type ${USER_COMMAND[named[1]]},\n`
    + '  or you can send the control form for them to confirm.'));
}

function gate(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  if (String(hookPayload.tool_name || '') === 'Skill') return skillAnswer(hookPayload);
  // Before the off check: switching back on must work while lastmile is off.
  const control = controlCall(hookPayload);
  if (control && control.exact) return controlAnswer(control, hookPayload, sessionId);
  const creations = recognise(hookPayload);
  if (!creations.length || loadState(sessionId).off) return null;
  try { // a creation is recognised: from here on, any failure denies
    return decide(hookPayload, sessionId, creations);
  } catch (error) {
    return preToolAnswer('deny', sections(`Not created: ${creations[0].kind}`, `Why: lastmile could not check it:\n  ${error.message}`,
      'For Claude:\n  Stop and tell the user. They can type /lastmile:off,\n  or start Claude Code with LASTMILE_GATE=off.'));
  }
}

// Git Bash spells C:\x as /c/x, which Node on Windows resolves to <drive>:\c\x; read that back as C:\x when only it exists.
function gitBashDirectory(directory, toolName) {
  const drivePath = /^[A-Za-z]:\\([A-Za-z])(?:\\(.*))?$/.exec(directory);
  if (process.platform !== 'win32' || toolName !== 'Bash' || !drivePath || fileSystem.existsSync(directory)) return directory;
  return `${drivePath[1].toUpperCase()}:\\${drivePath[2] || ''}`;
}

function decide(hookPayload, sessionId, creations) {
  const startedAt = Date.now();
  const agentId = hookPayload.agent_id;
  const checked = new Map();
  const cwd = String(hookPayload.cwd || '');
  for (const creation of creations) {
    const directory = creation.directory && gitBashDirectory(creation.directory, String(hookPayload.tool_name || ''));
    const resolvable = directory && fileSystem.existsSync(directory);
    const repo = repoRoot(resolvable ? directory : cwd);
    const named = creation.branchName && creation.branchName !== '?';
    if (named && repo && git(repo, ['rev-parse', '-q', '--verify', `refs/heads/${creation.branchName}`]).status === 0) continue;
    const checkKey = `${repo}|${creation.forge || ''}|${creation.repoSlug}|${creation.kind === 'pull request'}`;
    if (!checked.has(checkKey)) checked.set(checkKey, openWork(creation, repo, startedAt, sessionId));
    const { items, unread } = checked.get(checkKey);
    if (!items.length && !unread) continue;
    const where = creation.repoSlug || repo || 'this repository';
    const heading = `Not created: ${creation.kind}\nRepository: ${where}`;
    const openSection = items.length ? `Open work:\n${items.map((item) => `  - ${item.line}`).join('\n')}` : '';
    const unreadSection = unread
      ? `Your open ${unread.label} could not be checked:\n${unread.cause.map((line) => `  ${line}`).join('\n')}` : '';
    const listing = sections(openSection, unreadSection);
    const rideAlong = items.length ? 'Ride-along test:\n  Found doing this work, same deploy unit as an open branch, no riskier,\n'
      + '  switches nothing on, reverts alone, verified?\n  Commit it there as its own commit. If not, the user can let one creation through.' : '';
    const state = loadState(sessionId);
    if (agentId) {
      if (String(process.env.LASTMILE_SUBAGENT_CREATE || '').trim().toLowerCase() === 'allow') continue;
      logDecision(sessionId, { decision: 'deny-subagent', repo: where, kind: creation.kind });
      return preToolAnswer('deny', sections(heading, listing, rideAlong, 'For the subagent:\n'
        + '  Subagents cannot create a branch or pull request here, and have no override.\n'
        + '  Stop, and report to your caller what you would have created and why.'));
    }
    const approval = liveSplit(state) || {};
    if (approval.repo === '*' || approval.repo === where) {
      updateState(sessionId, (latest) => { delete latest.split_ok; });
      logDecision(sessionId, { decision: 'allow-split-ok', repo: where, kind: creation.kind });
      continue;
    }
    if (creation.splitRequested && !PROMPTING_MODES.has(String(hookPayload.permission_mode || ''))) {
      logDecision(sessionId, { decision: 'deny-no-prompt', repo: where, kind: creation.kind });
      return preToolAnswer('deny', sections(heading,
        `Why: in permission mode "${hookPayload.permission_mode || 'unknown'}" Claude Code cannot ask the user\n`
        + 'to confirm LASTMILE_SPLIT=1.', listing,
        `For Claude:\n  Tell the user what is open. They can type ${USER_COMMAND.split}.`));
    }
    if (creation.splitRequested) {
      logDecision(sessionId, { decision: 'ask', repo: where, kind: creation.kind });
      return preToolAnswer('ask', sections(`lastmile: create this ${creation.kind} even though work is open?\nRepository: ${where}`,
        listing, 'Approve only if you asked for it.'));
    }
    updateState(sessionId, (latest) => { latest.last_denied = where; });
    logDecision(sessionId, { decision: 'deny', repo: where, kind: creation.kind });
    const heldAt = items.length && repo ? otherWorktreeHolding(repo, items[0].branch, DEADLINE_MILLISECONDS - (Date.now() - startedAt)) : '';
    let firstChoice = '  1. Fix the cause above, then try again.';
    if (heldAt) firstChoice = `  1. Put this work on the open branch as its own commit,\n     in the worktree that has it checked out:\n     ${heldAt}`;
    else if (items.length) firstChoice = `  1. Put this work on the open branch as its own commit:\n     git switch ${items[0].branch}`;
    return preToolAnswer('deny', sections(heading, listing, rideAlong,
      `Choices:\n${firstChoice}\n  2. Create it anyway: the user says so, or types /lastmile:split`,
      'For Claude:\n'
      + '  Stop and tell the user the two choices in plain words.\n'
      + '  Create it anyway only after the user says so in their own words. Then:\n'
      + '  - first write one line naming the action, for example:\n'
      + '    "You asked to create it anyway, so I am sending it with lastmile\'s split;\n'
      + '    you will be asked to confirm."\n'
      + '  - then re-send the same command prefixed with\n'
      + '      LASTMILE_SPLIT=1             (Bash)\n'
      + '      $env:LASTMILE_SPLIT=1;       (PowerShell)\n'
      + '  The user then confirms at the prompt.'));
  }
  return null;
}

// ------------------------------------------------------------------ evidence

// True when the tool's success can only mean this stage succeeded: no pipe, ||, ;, & or nesting.
function statusIsItsOwn(stage) {
  return !stage.nested && !['|', '||', '(', '`'].includes(stage.before) && (stage.after === '' || stage.after === '&&');
}

function record(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const toolName = String(hookPayload.tool_name || '');
  const toolInput = hookPayload.tool_input || {};
  if (toolName === 'Bash' || toolName === 'PowerShell') takeBranchBaseline(sessionId, String(hookPayload.cwd || ''));
  const state = loadState(sessionId);
  const controlAction = (state.control_calls || {})[String(hookPayload.tool_use_id || '')];
  if (controlAction) { // the gate answered this very call; for off, split and init-confirm the user confirmed it
    updateState(sessionId, (latest) => { delete (latest.control_calls || {})[hookPayload.tool_use_id]; });
    const outcome = runAction(controlAction, hookPayload, sessionId);
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `lastmile ${controlAction} (${clockTime()}): ${outcome}` } };
  }
  if (controlCall(hookPayload)) {
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'lastmile did nothing: its control form works '
      + `only as the whole command, alone: node "${__filename}" control <action>. ${VALID_CONTROL}` } };
  }
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    // An edit in a configured repository the state does not hold (never seen, or dropped at a prompt) registers it as changed.
    const editedFile = String(toolInput.file_path || toolInput.notebook_path || '');
    const repo = editedFile ? repoRoot(pathTools.dirname(editedFile)) : '';
    if (repo && configuredCommands(repo) !== null && !(state.repos || {})[repo]) {
      updateState(sessionId, (latest) => { latest.repos = { ...(latest.repos || {}), [repo]: latest.repos?.[repo] || { prior: null } }; });
    }
    return null;
  }
  const toolResponse = hookPayload.tool_response || {};
  if (toolInput.run_in_background || toolResponse.interrupted) return null;
  const commandText = String(toolInput.command || '');
  const cwd = String(hookPayload.cwd || '');
  const knownRepos = new Set([repoRoot(cwd), ...Object.keys(state.repos || {})].filter(Boolean));
  const wanted = new Map();
  for (const repo of knownRepos) {
    const commands = configuredCommands(repo);
    if (Array.isArray(commands) && commands.some((entry) => commandText.includes(entry.split(' ')[0]))) wanted.set(repo, commands);
  }
  if (!wanted.size) return null;
  let parsed;
  try {
    parsed = splitStages(commandText, cwd, toolName === 'PowerShell');
  } catch (error) {
    return null;
  }
  const runs = parsed.filter(statusIsItsOwn)
    .map((stage) => ({ repo: repoRoot(stage.directory), text: stage.words.join(' ') }))
    .filter((run) => (wanted.get(run.repo) || []).includes(run.text));
  if (!runs.length) return null;
  const treePrints = new Map(runs.map((run) => [run.repo, fingerprint(run.repo)]));
  updateState(sessionId, (latest) => {
    latest.repos = latest.repos || {};
    for (const run of runs) {
      if (!treePrints.get(run.repo)) continue;
      // A repository missing from state starts here: a run is not a change.
      const entry = latest.repos[run.repo] = latest.repos[run.repo] || { prior: treePrints.get(run.repo) };
      entry.runs = { ...(entry.runs || {}), [run.text]: treePrints.get(run.repo) };
    }
  });
  return null;
}

// Main session only. A configured repository whose tree differs from the turn's start, with a configured command
// that has not succeeded at the current tree, blocks once per turn. Nothing else: no context, no second block.
function stop(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const state = loadState(sessionId);
  const currentTurn = turnKey(hookPayload, state);
  if (state.off || hookPayload.stop_hook_active || (state.blocked || []).includes(currentTurn)) return null;
  const missing = [];
  for (const [repo, entry] of Object.entries(state.repos || {})) {
    const commands = configuredCommands(repo);
    const currentPrint = commands === null ? null : fingerprint(repo);
    if (!currentPrint || currentPrint === entry.prior) continue;
    if (typeof commands === 'string') missing.push(`${repo}:\n      ${commands}`);
    else {
      for (const command of commands) {
        if ((entry.runs || {})[command] !== currentPrint) missing.push(`${repo}:\n      ${command}`);
      }
    }
  }
  if (!missing.length) return null;
  updateState(sessionId, (latest) => { latest.blocked = [...(latest.blocked || []), currentTurn].slice(-20); });
  logDecision(sessionId, { decision: gateMode() === 'on' ? 'block' : 'remind', missing });
  const reason = sections('Not finished: files changed since these .lastmile.json commands last passed.',
    `Not passed since the change:\n${missing.map((item) => `  - ${item}`).join('\n')}`,
    'For Claude:\n  Run them now and report what they printed.\n  If one cannot run here, tell the user which one and why.');
  return gateMode() === 'on' ? { decision: 'block', reason } : { systemMessage: reason };
}

// ------------------------------------------------------------------ core, installer, user commands

// A text file with LF line ends and no byte-order mark, however git checked it out: a Windows clone with
// core.autocrlf gives the plugin's own files CRLF.
function readText(textFile) {
  return fileSystem.readFileSync(textFile, 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

function skillCore(skillFile = pathTools.join(PLUGIN_ROOT, 'skills', 'lastmile', 'SKILL.md')) {
  let skillText = '';
  try {
    skillText = readText(skillFile);
  } catch (error) {
    return '';
  }
  const section = /^## Core\n[\s\S]*?(?=^## |(?![\s\S]))/m.exec(skillText);
  if (!section) return '';
  // The model gets the real script path, as Claude Code substitutes it when it renders a plugin skill.
  const core = section[0].trim().split('${CLAUDE_PLUGIN_ROOT}').join(PLUGIN_ROOT);
  if (core.length <= CORE_CHARACTER_CAP) return core;
  return core.slice(0, CORE_CHARACTER_CAP) + `\n[lastmile: core cut at ${CORE_CHARACTER_CAP} characters; read the rest in ${skillFile}]`;
}

function detectTestCommands(repo) {
  return detectTestSetup(repo).commands;
}

// The test command a repository's files point to, from a short table, with the file that showed it.
// Artifact commands are the user's to name.
function detectTestSetup(repo) {
  const found = (command, evidence) => ({ commands: [command], evidence });
  const exists = (name) => fileSystem.existsSync(pathTools.join(repo, name));
  const read = (name) => {
    try {
      return readText(pathTools.join(repo, name));
    } catch (error) {
      return '';
    }
  };
  // `dotnet test` refuses a folder holding more than one solution, or no solution and more than one project.
  const rootFiles = safeList(repo);
  const solutions = rootFiles.filter((name) => /\.(?:sln|slnx)$/i.test(name));
  const projects = rootFiles.filter((name) => /\.(?:csproj|fsproj)$/i.test(name));
  if (solutions.length === 1) return found('dotnet test', solutions[0]);
  if (!solutions.length && projects.length === 1) return found('dotnet test', projects[0]);
  try {
    const testScript = (JSON.parse(read('package.json') || '{}').scripts || {}).test;
    if (testScript && !/no test specified/.test(testScript)) return found('npm test', 'the "test" script in package.json');
  } catch (error) { /* not JSON */ }
  if (/^test\s*:(?!=)/m.test(read('Makefile') + read('GNUmakefile'))) return found('make test', 'the test: rule in the Makefile'); // not `test := ...`
  if (exists('go.mod')) return found('go test ./...', 'go.mod');
  if (exists('Cargo.toml')) return found('cargo test', 'Cargo.toml');
  if (exists('pytest.ini')) return found('python -m pytest', 'pytest.ini');
  if (/\[tool\.pytest/.test(read('pyproject.toml'))) return found('python -m pytest', 'the [tool.pytest] table in pyproject.toml');
  return { commands: [], evidence: '' };
}

// Why `lastmile init` would not write here, or '' when it would.
function initRefusal(repo) {
  if (disabledHooks().has('init')) return 'LASTMILE_DISABLE includes init';
  if (!repo) return 'this is not inside a git repository';
  if (fileSystem.existsSync(pathTools.join(repo, '.lastmile.json'))) return '.lastmile.json already exists, and is never overwritten';
  if (git(repo, ['check-ignore', '-q', '.lastmile.json']).status === 0) return '.lastmile.json would be ignored by git here';
  if (!detectTestCommands(repo).length) return 'no test command was detected; write .lastmile.json by hand (see the lastmile README)';
  return '';
}

function session(hookPayload) {
  takeBranchBaseline(String(hookPayload.session_id || ''), String(hookPayload.cwd || '')); // so a branch the first call makes is seen
  if (loadState(String(hookPayload.session_id || '')).off) return null;
  const core = skillCore();
  const repo = repoRoot(String(hookPayload.cwd || ''));
  const proposal = repo && !initRefusal(repo)
    ? `lastmile: ${repo} has no .lastmile.json yet, so nothing checks that tests ran before a turn ends. Type /lastmile:init `
      + 'to see the file it would write; nothing is written until you confirm.' : '';
  if (!core && !proposal) return null;
  const response = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: [core, proposal].filter(Boolean).join('\n\n') } };
  if (proposal) response.systemMessage = proposal;
  return response;
}

function subagent(hookPayload) {
  const core = skillCore();
  if (!core || loadState(String(hookPayload.session_id || '')).off) return null;
  return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: core } };
}

function clockTime() {
  return new Date().toTimeString().slice(0, 8);
}

function statusReport(sessionId) {
  const state = loadState(sessionId);
  const lines = [`lastmile is ${state.off || gateMode() === 'off' ? 'OFF' : 'ON'} for this session${gateMode() === 'remind' ? ' (remind only: nothing is blocked)' : ''}.`];
  for (const [repo, entry] of Object.entries(state.repos || {})) {
    const commands = configuredCommands(repo);
    if (!Array.isArray(commands)) continue;
    const currentPrint = fingerprint(repo);
    const stale = commands.filter((command) => (entry.runs || {})[command] !== currentPrint);
    lines.push(`${repo}: ${stale.length ? `not run since the last change: ${stale.join(', ')}` : 'every .lastmile.json command has passed since the last change'}`);
  }
  const approval = liveSplit(state);
  if (approval) {
    const lastTurn = (state.turn || 0) > (approval.turn || 0);
    lines.push(`Approved by you at ${approval.clock}: the next new branch or pull request in ${approval.repo}. `
      + `It expires ${lastTurn ? 'when you send' : 'after'} your next message to Claude.`);
  }
  lines.push(`Decision log: ${pathTools.join(stateDir(), 'sessions')}`);
  return lines.join('\n');
}

// Step one, `lastmile init`: a preview of exactly what would be written and where, kept as the pending plan.
function previewInit(hookPayload, sessionId) {
  const repo = repoRoot(String(hookPayload.cwd || ''));
  const refusal = initRefusal(repo);
  if (refusal) return `Nothing to write: ${refusal}.`;
  const setup = detectTestSetup(repo);
  const plan = { repo, path: pathTools.join(repo, '.lastmile.json'), content: JSON.stringify({ test: setup.commands, artifact: [] }, null, 2) + '\n' };
  updateState(sessionId, (latest) => { latest.pending_init = plan; });
  return `Nothing written yet. This is what /lastmile:init-confirm would create:\n${plan.path}\n${plan.content}`
    + `(test: found from ${setup.evidence}. The artifact list is empty: what your users receive is yours to name.)\n`
    + 'To write exactly this, type /lastmile:init-confirm.';
}

// Step two, `lastmile init confirm`: write the previewed plan, never over an existing file, then read it back.
function confirmInit(hookPayload, sessionId) {
  const repo = repoRoot(String(hookPayload.cwd || ''));
  const state = loadState(sessionId);
  const plan = state.pending_init;
  const earlier = state.init_written || {};
  if (!plan && earlier.repo === repo) return `Already written at ${earlier.clock}: ${earlier.path}. Nothing changed.`;
  if (!plan || plan.repo !== repo) return 'Nothing written: there is no preview for this repository. Type /lastmile:init first to see what it would write.';
  const refusal = initRefusal(repo);
  if (refusal) return `Nothing written: ${refusal}.`;
  fileSystem.writeFileSync(plan.path, plan.content, { flag: 'wx' });
  const written = readText(plan.path);
  const treePrint = fingerprint(repo);
  updateState(sessionId, (latest) => {
    delete latest.pending_init;
    latest.init_written = { repo, path: plan.path, clock: clockTime() };
    latest.repos = { ...(latest.repos || {}), [repo]: { prior: treePrint, runs: {} } };
  });
  return `Written: ${plan.path}\n${written}Next: add the command that builds or runs what your users receive to "artifact", `
    + 'and commit the file with your next change.';
}

// A split approval covers the turn it was given in and the one after. Past that it is expired, wherever it is read.
function liveSplit(state) {
  const approval = state.split_ok;
  return approval && (state.turn || 0) <= (approval.turn || 0) + 1 ? approval : null;
}

const SPLIT_REPEAT_MILLISECONDS = 60000; // a second `lastmile split ok` this soon is a resend, not a second approval

// off, on, reset and split; a repeat changes nothing and says since when.
function switchCommand(action, sessionId) {
  const state = loadState(sessionId);
  if (action === 'off') {
    if (state.off) return `lastmile was already OFF, since ${state.off_at}. Nothing changed.`;
    updateState(sessionId, (latest) => { latest.off = true; latest.off_at = clockTime(); });
    return 'lastmile is OFF for this session.\nType /lastmile:on to turn it back on.';
  }
  if (action === 'on') {
    if (!state.off) return 'lastmile was already ON. Nothing changed.';
    updateState(sessionId, (latest) => { delete latest.off; delete latest.off_at; });
    return 'lastmile is ON again for this session.';
  }
  if (action === 'reset') {
    updateState(sessionId, (latest) => { for (const key of Object.keys(latest)) delete latest[key]; });
    return `lastmile is ON${state.off ? ' again' : ''}. This session's lastmile state is cleared.`;
  }
  const waiting = liveSplit(state);
  if (waiting) return `Already approved at ${waiting.clock}, and not used yet. Nothing changed: it still lets one creation through.`;
  const recentlyUsed = !state.split_ok && state.split_granted && Date.now() - state.split_granted.epoch < SPLIT_REPEAT_MILLISECONDS;
  if (recentlyUsed) {
    return `Already approved at ${state.split_granted.clock} and used. Nothing changed: a repeat within a minute does not `
      + 'allow a second creation.';
  }
  const grant = { repo: state.last_denied || '*', turn: state.turn || 0, clock: clockTime(), epoch: Date.now() };
  updateState(sessionId, (latest) => { latest.split_ok = grant; latest.split_granted = grant; });
  const where = grant.repo === '*' ? 'any repository' : grant.repo;
  return `Approved: the next new branch or pull request in ${where} will be let through, once. Unused, the approval expires within your next two messages to Claude.`;
}

// The six actions every route reaches (slash command, the model's control form, typed phrase), plus typed reset.
const READ_ONLY_ACTIONS = ['status', 'init', 'on'];
const LOOSENING_ACTIONS = ['off', 'split', 'init-confirm'];
const TYPED_ACTIONS = { status: 'status', init: 'init', 'init confirm': 'init-confirm', 'on': 'on', off: 'off', 'split ok': 'split', reset: 'reset' };

function runAction(action, hookPayload, sessionId) {
  logDecision(sessionId, { decision: `user-${action}` });
  if (action === 'status') return statusReport(sessionId);
  if (action === 'init') return previewInit(hookPayload, sessionId);
  if (action === 'init-confirm') return confirmInit(hookPayload, sessionId);
  return switchCommand(action, sessionId);
}

// UserPromptExpansion fires only when the user types the command, never when the model calls the Skill tool, so a
// typed /lastmile:<action> is the user's own act. The outcome goes to the model as context; nothing is blocked.
function expand(hookPayload) {
  const named = /^lastmile:([a-z-]+)$/.exec(String(hookPayload.command_name || ''));
  if (!named || ![...READ_ONLY_ACTIONS, ...LOOSENING_ACTIONS].includes(named[1])) return null;
  const sessionId = String(hookPayload.session_id || '');
  const outcome = runAction(named[1], hookPayload, sessionId);
  return { hookSpecificOutput: { hookEventName: 'UserPromptExpansion',
    additionalContext: `lastmile /lastmile:${named[1]} (${clockTime()}): ${outcome}\nHandled by lastmile when the user typed the command.` } };
}

function prompt(hookPayload) {
  const sessionId = String(hookPayload.session_id || '');
  const typed = /^\s*lastmile\s+(status|reset|on|off|split\s+ok|init(?:\s+confirm)?)\s*[.!]?\s*$/i.exec(String(hookPayload.prompt || ''));
  if (!typed) {
    // A new turn starts from the tree as it is now, so the user's own edits between turns never count.
    // Each configured repository costs one fingerprint; one not refreshed within the budget is dropped, never
    // counted as changed, and an edit in it registers it again.
    pruneOldSessions();
    const refreshUntil = Date.now() + PROMPT_REFRESH_MILLISECONDS;
    const candidates = new Set([...Object.keys(loadState(sessionId).repos || {}), repoRoot(String(hookPayload.cwd || ''))]);
    const startingPrints = {};
    for (const repo of candidates) {
      if (!repo || configuredCommands(repo) === null || Date.now() >= refreshUntil) continue;
      const treePrint = fingerprint(repo, refreshUntil - Date.now());
      if (treePrint) startingPrints[repo] = treePrint;
    }
    updateState(sessionId, (latest) => {
      latest.turn = (latest.turn || 0) + 1;
      latest.repos = Object.fromEntries(Object.entries(startingPrints)
        .map(([repo, treePrint]) => [repo, { prior: treePrint, runs: (latest.repos?.[repo] || {}).runs || {} }]));
    });
    return null;
  }
  const commandWord = typed[1].toLowerCase().split(/\s+/).join(' ');
  const outcome = runAction(TYPED_ACTIONS[commandWord], hookPayload, sessionId);
  // Claude Code shows a UserPromptSubmit block under its own "blocked by hook" label; this text says what happened.
  const message = `lastmile ${commandWord} (${clockTime()}): ${outcome}\nHandled by lastmile; nothing was sent to Claude.`;
  return { decision: 'block', reason: message, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } };
}

// ------------------------------------------------------------------ entry point

const ROLES = { gate, record, stop, session, subagent, prompt, expand };

function readPayload() {
  const chunks = [];
  let total = 0;
  const chunk = Buffer.alloc(65536);
  const giveUpAt = Date.now() + 5000;
  for (;;) {
    let bytesRead = 0;
    try {
      bytesRead = fileSystem.readSync(0, chunk, 0, chunk.length, null);
    } catch (error) {
      if (error.code === 'EAGAIN' && Date.now() < giveUpAt) {
        sleepMilliseconds(10);
        continue;
      }
      if (error.code === 'EOF' || error.code === 'EAGAIN') break;
      throw error;
    }
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    total += bytesRead;
    if (total > MAX_PAYLOAD_BYTES) throw new Error('the hook input is larger than 8 MB, so it was not checked');
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
}

// Answer one hook call. Always exits 0; writes nothing when there is nothing to say.
function main(roleName) {
  const role = ROLES[roleName];
  let response = null;
  if (role && gateMode() !== 'off' && !disabledHooks().has(roleName)) {
    try {
      const hookPayload = readPayload();
      response = hookPayload && typeof hookPayload === 'object' ? role(hookPayload) : null;
    } catch (error) { // before a creation is recognised, every failure lets the call through
      response = { systemMessage: `lastmile could not run its ${roleName} check, so this went ahead unchecked: ${error.message}` };
    }
  }
  if (response) fileSystem.writeSync(1, JSON.stringify(response));
  process.exitCode = 0;
}

// Run as `node lastmile.js control <action>` (the model's control form): the hooks around the call do the work.
if (require.main === module && process.argv[2] === 'control') {
  process.stdout.write(`lastmile control ${process.argv[3] || ''}: lastmile's own answer comes with this call's result. `
    + 'If there is none, nothing changed: send the command alone, exactly as the lastmile skill gives it.\n');
}

module.exports = { main, ROLES, tokenize, splitStages, recognise, gate, record, stop, session, subagent, prompt, expand, skillCore,
  detectTestCommands, initRefusal, fingerprint, turnKey, loadState, updateState, openWork, runCommand, commonDirFrom, CORE_CHARACTER_CAP };
