// A cold build is refused, not watched for (PIPT-127; Nelson, 2026-12-06: a build that isn't warm is
// cancelled at once, by the tools, not by agents watching). A local build runs here against the
// kept build folder (copy) it builds in: the moment cargo compiles a third-party crate (a
// registry's or git's, not a path in the workspace) the copy should already hold, the build's
// process tree is killed and this says which crate and why:
// - the copy is empty, so the whole build is cold;
// - the copy's units of that crate came from another CARGO_HOME, whose path cargo's record of each
//   crate's source names, so every crate compiles again;
// - the copy has that crate at that version (or commit) only compiled in full and this build
//   checks it (cargo check or clippy in a copy tests built), or the other way round;
// - otherwise its features, flags or environment differ from what the copy's builds used.
// A crate at a version or commit the copy has never built (a lock change) compiles normally. A
// deliberate first fill or rebuild passes with --allow-cold "<reason>" (or CI_ALLOW_COLD).
// A build that would read a Cargo config above its git checkout (a worktree nested in its main
// checkout) is refused before it starts, --allow-cold or not (outerCargoConfigs, PIPT-131).
//
// It imports only node's own modules, so a helper can carry it to another PC and run it there:
// cache.mjs exec runs every local build through it, and the hub's remote-build ships it with each
// build. CLI: node cold.mjs --dir <copy> [--allow-cold "<reason>"] (-- <command> [args...] |
// --shell-env <VAR>); --shell-env runs the command line held in that environment variable through
// the shell (cmd on Windows, sh elsewhere), exactly as written. Exits with the command's status, or
// 3 when it was refused.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const subfolders = dir => fs.readdirSync(dir, {withFileTypes: true}).filter(e => e.isDirectory()).map(e => e.name);
export const subfoldersOf = dir => { try { return subfolders(dir); } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []; throw error; } };
// Every unit folder in a copy, as units.mjs unitOf names them: under `<profile>/build/`, the
// profile one folder deep (debug) or two with a target (x86_64-pc-windows-msvc/release).
export function unitFolders(dir) {
  const found = [];
  const look = rel => {
    const build = path.join(dir, ...rel.split('/'), 'build');
    for (const pkg of subfoldersOf(build)) for (const unit of subfoldersOf(path.join(build, pkg))) if (/^[0-9a-f]{16}$/.test(unit)) found.push(`${rel}/build/${pkg}/${unit}`);
  };
  for (const top of subfoldersOf(dir)) {
    look(top);
    for (const sub of subfoldersOf(path.join(dir, top))) if (sub !== 'build') look(`${top}/${sub}`);
  }
  return found;
}

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const plain = line => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
// What makes two builds of a crate the same crate: its name and version from a registry, or its
// name and commit (seven hex, as cargo's git checkouts are named) from git.
const crateKey = (name, {version, commit}) => commit ? `${name} #${commit.slice(0, 7)}` : `${name} ${version}`;

// A crate cargo says it builds, from its `Compiling` or `Checking` line: `Compiling serde
// v1.0.200` (a registry's), `Compiling gotime v0.1.8 (https://…/gotime#61f7874c)` (git's), or a
// path in parentheses (the workspace's own, or a crate patched in from a folder), which is own.
// null for any other line.
export function builtCrate(line) {
  const match = plain(line).match(/^\s*(Compiling|Checking)\s+(\S+)\s+v(\S+)(?:\s+\((.*)\))?\s*$/);
  if (!match) return null;
  const [, verb, name, version, where = ''] = match;
  if (/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(where)) return {own: true, verb, name, version};
  const commit = where.match(/#([0-9a-f]{7,})$/)?.[1] || null;
  return {own: false, verb, name, version, source: where || 'the registry', key: crateKey(name, {version, commit})};
}

// A unit cargo was building when its build stopped (killed, or out of disk). Before cargo compiles a
// unit it empties the unit's fingerprint (fingerprint/<kind>-<target>, the hash of what it was built
// from) and writes it again only once the unit is done, so an empty one marks a unit left
// half-written; cargo builds it again whatever its folder holds, which is not cold. On 2026-12-07 a
// build cold.mjs killed on upstairspc left prompt-links with only its .rmeta and an empty
// fingerprint in ix/ix's build-win32 copy; read as "only checked", it refused every later build
// there until CI's next run rebuilt the unit. A unit with no fingerprint folder is judged by its
// outputs alone, as before.
export function unfinishedUnit(unit) {
  let names;
  try { names = fs.readdirSync(path.join(unit, 'fingerprint')); } catch { return false; }
  return names.some(name => !/^(?:dep|output)-|\.json$|^invoked\.timestamp$/.test(name) && fs.statSync(path.join(unit, 'fingerprint', name)).size === 0);
}

// The environment variables a unit's crate read as it compiled (env! and option_env!), as rustc
// records them in its dep-info: `# env-dep:NAME=value`, or `# env-dep:NAME` when unset. Cargo builds
// the crate again whenever one's value changes, which is not cold either: prompt-links records
// VERSION, which a release build sets, and a local build without it, at 2026-12-06 23:45 and
// 2026-12-07 05:23 on upstairspc, was refused as "features, flags or environment differ". Those cargo
// sets for each crate itself (CARGO_*, OUT_DIR) are left out: no caller's environment sets them.
const envDeps = text => [...text.matchAll(/^# env-dep:([^=\r\n]+)(?:=([^\r\n]*))?\r?$/gm)]
  .filter(([, name]) => !/^(?:CARGO_|OUT_DIR$)/.test(name)).map(([, name, value]) => [name, value ?? null]);
// A value as rustc writes it in dep-info.
const depValue = value => value == null ? null : value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r');

// The third-party crates a copy holds, read from the copy itself: each unit's dep-info file
// (out/<crate>-<hash>.d) lists the crate's source files, whose path says where it came from:
// <CARGO_HOME>/registry/src/<index>/<name>-<version>/… for a registry's crate, or
// <CARGO_HOME>/git/checkouts/<repo>-<hash>/<commit>/… for git's (any other path is the run's own).
// The unit's outputs say how it was built: compiled in full (a library, program or build script)
// or only checked (metadata alone). A map of crate key to {kinds, homes, envs}: envs, each
// environment variable its units read (envDeps) to the values they were built with.
export function heldCrates(dir) {
  const held = new Map();
  const registry = /(?:^|[^\S\\])([^\s]+?)[\\/]registry[\\/]src[\\/][^\\/\s]+[\\/]([^\\/\s]+?)-(\d+\.\d+\.\d+[^\\/\s]*)[\\/]/;
  const git = /(?:^|[^\S\\])([^\s]+?)[\\/]git[\\/]checkouts[\\/][^\\/\s]+[\\/]([0-9a-f]{7,})[\\/]/;
  for (const unit of unitFolders(dir)) {
    const folder = path.join(dir, ...unit.split('/')), out = path.join(folder, 'out');
    let files;
    try { files = fs.readdirSync(out); } catch { continue; }
    const depInfo = files.find(file => file.endsWith('.d'));
    if (!depInfo) continue; // a build script's run: its outputs, not a crate built
    if (unfinishedUnit(folder)) continue;
    let text;
    try { text = fs.readFileSync(path.join(out, depInfo), 'utf8'); } catch { continue; }
    const name = unit.split('/').at(-2);
    const fromRegistry = text.match(registry), fromGit = fromRegistry ? null : text.match(git);
    const found = fromRegistry ? {home: fromRegistry[1], key: crateKey(fromRegistry[2], {version: fromRegistry[3]})}
      : fromGit ? {home: fromGit[1], key: crateKey(name, {commit: fromGit[2]})} : null;
    if (!found) continue;
    // Only a finished unit is held: an interrupted build (killed, or out of disk) leaves dep-info
    // and object files but no library or program, and cargo rightly builds it again.
    const full = files.some(file => /\.(rlib|dll|so|dylib|exe)$/.test(file) || /^build[-_]script[-_]build(-[0-9a-f]{16})?$/.test(file));
    const checked = !full && files.some(file => file.endsWith('.rmeta'));
    if (!full && !checked) continue;
    const entry = held.get(found.key) || {kinds: new Set(), homes: new Set(), envs: new Map()};
    entry.kinds.add(full ? 'Compiling' : 'Checking');
    entry.homes.add(found.home);
    for (const [variable, value] of envDeps(text)) entry.envs.set(variable, (entry.envs.get(variable) || new Set()).add(value));
    held.set(found.key, entry);
  }
  return held;
}

// Whether a line of the build's output shows it running cold: the crate and why, or null. claim:
// the copy (dir), how many unit folders it holds (units), what it holds (heldCrates) and the
// CARGO_HOME this build uses (home); env, the build's environment.
export function coldCrate(line, claim, env = process.env) {
  const crate = builtCrate(line);
  if (!crate || crate.own) return null;
  const what = `${crate.name} v${crate.version} (${crate.source})`;
  if (!claim.units) return {crate: what, why: `the copy ${claim.dir} is empty, so the whole build is cold`};
  const held = claim.held.get(crate.key);
  if (!held) return null; // a version or commit the copy never built
  if (![...held.homes].some(home => samePath(home, claim.home))) return {crate: what, why: `the copy built it from CARGO_HOME ${[...held.homes].join(', ')} and this build uses ${claim.home}, so every crate compiles again`};
  if (!held.kinds.has(crate.verb)) return {crate: what, why: crate.verb === 'Checking'
    ? `the copy holds it compiled in full, never only checked, so this check or clippy compiles every crate again as metadata`
    : `the copy holds it only checked (cargo check or clippy), so this build compiles every crate again in full`};
  // An environment variable the crate reads at another value than the copy built it with: cargo
  // builds it again, and only the crates that read it.
  if ([...(held.envs || [])].some(([variable, values]) => [...values].some(value => value !== depValue(env[variable])))) return null;
  return {crate: what, why: `the copy ${claim.dir} already built it, so this build's features, flags or environment differ from the copy's builds`};
}

// The Cargo configs a build in cwd reads from folders above its git checkout (PIPT-131). Cargo
// reads every .cargo/config.toml (or .cargo/config) from the working folder up to the drive's root
// and joins their arrays, so a worktree nested in its main checkout (<checkout>/.claude/worktrees/
// <branch>) reads the checkout's config too and builds every crate with its rustflags twice: a new
// unit hash for every crate, all of them compiled again in the copy, and units no CI build uses
// left behind (ix/ix's worktrees under D:\repos\ordos, 2026-12-06 and 07: about 1,400 dead units in
// nelsonlaptop's copy). CI's checkout has no Cargo config above it. CARGO_HOME's own config is
// read either way and doesn't count; outside a git checkout nothing is checked.
const gitTop = cwd => {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
  return result.status === 0 && result.stdout.trim() ? path.resolve(result.stdout.trim()) : null;
};
export function outerCargoConfigs(cwd = process.cwd(), env = process.env, top = gitTop(cwd)) {
  if (!top) return [];
  const home = path.resolve(env.CARGO_HOME || path.join(os.homedir(), '.cargo')), found = [];
  for (let dir = path.dirname(top); ; dir = path.dirname(dir)) {
    const cargo = path.join(dir, '.cargo');
    if (!samePath(cargo, home)) for (const name of ['config.toml', 'config']) {
      const file = path.join(cargo, name);
      try { if (fs.statSync(file).isFile()) found.push(file); } catch { /* none here */ }
    }
    if (path.dirname(dir) === dir) return found;
  }
}
export const outerConfigText = (files, cwd = process.cwd()) => `cold.mjs: refused before building: this build in ${cwd} would read ${files.join(', ')}, above its checkout, besides the checkout's own Cargo config. Cargo joins the rustflags of every config it reads, so every crate would build with other flags than CI's and compile again in the copy. Build in a worktree outside any folder with a .cargo config (git worktree add into %TEMP%\\claude\\<branch>), as CI's checkout is.`;

// Ends a process and everything it started. On Windows taskkill finds the tree by parent process,
// so a process started as it runs, or one whose parent had already ended, is missed; the command
// itself is ended either way.
function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {stdio: 'ignore'});
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is gone */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

// Runs the command, passing its output through, and kills it at the first cold crate unless
// allowCold says why it may run cold. command: an argument list, or {shell: <command line>}.
// Resolves with its exit status, 3 when killed, or 3 without starting it when it would read a
// Cargo config above its checkout (outerCargoConfigs), which --allow-cold doesn't pass: those
// units are never CI's. stdout, when given ({write, end}), is handed the command's stdout instead of
// the terminal: cache.mjs exec reads cargo's messages through it to record the units a build used.
// It resolves once the command has ended and its output is read, or grace (2 seconds) after the
// command ended when a process it started still holds the output open: on 2026-12-07 at 05:24 a
// killed build's linker (sign-build, which rustc had just started and taskkill missed) kept
// cache.mjs exec waiting on the pipe for 40 minutes, holding ix/ix's build-win32 copy, so CI's next
// run took an overflow copy.
export function runWatched(command, {claim, allowCold = null, env = process.env, cwd = process.cwd(), stdout = null, grace = 2000, log = text => process.stderr.write(text)}) {
  return new Promise((resolve, reject) => {
    const outer = outerCargoConfigs(cwd, env);
    if (outer.length) { log(`${outerConfigText(outer, cwd)}\n`); resolve(3); return; }
    const detached = process.platform !== 'win32', stdio = ['inherit', stdout ? 'pipe' : 'inherit', 'pipe'];
    const child = !Array.isArray(command)
      ? process.platform === 'win32'
        ? spawn(process.env.ComSpec || 'cmd.exe', [`/d /s /c "${command.shell}"`], {stdio, env, cwd, windowsVerbatimArguments: true})
        : spawn('sh', ['-c', command.shell], {stdio, env, cwd, detached})
      : spawn(command[0], command.slice(1), {stdio, env, cwd, detached});
    let pending = '', killed = false;
    const line = text => {
      if (killed || allowCold) return;
      const cold = coldCrate(text, claim, env);
      if (!cold) return;
      killed = true;
      log(`\ncold.mjs: refused a cold build: ${cold.crate} compiled though ${cold.why}. Killed it. A deliberate first fill or rebuild passes with --allow-cold "<reason>".\n`);
      killTree(child);
    };
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      log(chunk);
      const parts = (pending + chunk).split(/\r\n|\r|\n/);
      pending = parts.pop();
      parts.forEach(line);
    });
    if (stdout) { child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => stdout.write(chunk)); }
    let done = false, timer = null;
    const finish = status => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pending) line(pending);
      stdout?.end();
      resolve(killed ? 3 : status ?? 1);
    };
    child.on('error', reject);
    child.on('exit', status => {
      timer = setTimeout(() => {
        log(`\ncold.mjs: the command ended, but a process it started still holds its output open; not waiting for it\n`);
        child.stdout?.destroy();
        child.stderr.destroy();
        finish(status);
      }, grace);
    });
    child.on('close', finish);
  });
}

// Exits with status once what this process wrote has been handed on, not when nothing is left
// running: a process the command started that outlives it (runWatched) must not keep this one,
// or the copy cache.mjs exec claimed, alive.
export const exitWritten = status => process.stdout.write('', () => process.stderr.write('', () => process.exit(status)));

// What a build in dir is checked against, and the line saying so.
export function claimOf(dir, env = process.env) {
  const units = unitFolders(dir).length;
  return {dir, units, held: units ? heldCrates(dir) : new Map(), home: path.resolve(env.CARGO_HOME || path.join(os.homedir(), '.cargo'))};
}
export const claimText = claim => `cold.mjs: ${claim.dir} holds ${claim.units} unit folders, ${claim.held.size} third-party crates; a third-party crate it holds compiling again stops the build`;

const usage = 'usage: cold.mjs --dir <copy> [--allow-cold "<reason>"] (-- <command> [args...] | --shell-env <VAR>)';
export function coldArgs(args, env = process.env) {
  let dir = null, allowCold = env.CI_ALLOW_COLD || null, shellEnv = null, i = 0;
  for (; i < args.length && args[i] !== '--'; i += 2) {
    if (args[i] === '--dir') dir = args[i + 1];
    else if (args[i] === '--allow-cold') allowCold = args[i + 1];
    else if (args[i] === '--shell-env') shellEnv = args[i + 1];
    else throw new Error(usage);
  }
  if (!dir || (allowCold !== null && !String(allowCold || '').trim())) throw new Error(usage);
  if (shellEnv) { if (i < args.length || !env[shellEnv]) throw new Error(usage); return {dir, allowCold, command: {shell: env[shellEnv]}}; }
  if (args[i] !== '--' || args.length <= i + 1) throw new Error(usage);
  return {dir, allowCold, command: args.slice(i + 1)};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {dir, allowCold, command} = coldArgs(process.argv.slice(2));
  const claim = claimOf(dir);
  console.error(claimText(claim));
  if (allowCold) console.error(`cold.mjs: a cold build is allowed here: ${allowCold}`);
  exitWritten(await runWatched(command, {claim, allowCold}));
}
