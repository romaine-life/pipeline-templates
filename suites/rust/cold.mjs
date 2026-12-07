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
// there until CI's next run rebuilt the unit. A unit cargo planned but never started has no
// fingerprint at all: cargo makes every planned unit's fingerprint and out folders, empty, before it
// compiles anything (world batch run 465, killed by the ci node's out-of-memory at 11:23 on
// 2026-12-07, left xshell-macros' among 646 planned at 11:11, never compiled; run 472 compiled it and
// was refused, PIPT-140). So only a fingerprint holding a non-empty hash record marks a finished
// unit. A unit with no fingerprint folder is judged by its outputs alone, as before.
const hashRecord = name => !/^(?:dep|output)-|\.json$|^invoked\.timestamp$/.test(name);
const unfinishedRecords = (names, size) => {
  const records = names.filter(hashRecord);
  return !records.length || records.some(name => size(name) === 0);
};
export function unfinishedUnit(unit) {
  let names;
  try { names = fs.readdirSync(path.join(unit, 'fingerprint')); } catch { return false; }
  return unfinishedRecords(names, name => fs.statSync(path.join(unit, 'fingerprint', name)).size);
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
const registrySource = /(?:^|[^\S\\])([^\s]+?)[\\/]registry[\\/]src[\\/][^\\/\s]+[\\/]([^\\/\s]+?)-(\d+\.\d+\.\d+[^\\/\s]*)[\\/]/;
const gitSource = /(?:^|[^\S\\])([^\s]+?)[\\/]git[\\/]checkouts[\\/][^\\/\s]+[\\/]([0-9a-f]{7,})[\\/]/;
// One unit folder's third-party crate, as heldCrates reads it: {key, home, kind (Compiling or
// Checking), envs ([variable, value] pairs)}, or null for the run's own crate, a build script's run,
// or a unit left unfinished.
export function unitCrate(folder, unit) {
  const out = path.join(folder, 'out');
  let files;
  try { files = fs.readdirSync(out); } catch { return null; }
  const depInfo = files.find(file => file.endsWith('.d'));
  if (!depInfo) return null; // a build script's run: its outputs, not a crate built
  if (unfinishedUnit(folder)) return null;
  let text;
  try { text = fs.readFileSync(path.join(out, depInfo), 'utf8'); } catch { return null; }
  const name = unit.split('/').at(-2);
  const fromRegistry = text.match(registrySource), fromGit = fromRegistry ? null : text.match(gitSource);
  const found = fromRegistry ? {home: fromRegistry[1], key: crateKey(fromRegistry[2], {version: fromRegistry[3]})}
    : fromGit ? {home: fromGit[1], key: crateKey(name, {commit: fromGit[2]})} : null;
  if (!found) return null;
  // Only a finished unit is held: an interrupted build (killed, or out of disk) leaves dep-info
  // and object files but no library or program, and cargo rightly builds it again.
  const full = files.some(file => /\.(rlib|dll|so|dylib|exe)$/.test(file) || /^build[-_]script[-_]build(-[0-9a-f]{16})?$/.test(file));
  const checked = !full && files.some(file => file.endsWith('.rmeta'));
  if (!full && !checked) return null;
  return {...found, kind: full ? 'Compiling' : 'Checking', envs: envDeps(text)};
}
export function heldCrates(dir) {
  const held = new Map();
  for (const unit of unitFolders(dir)) {
    const found = unitCrate(path.join(dir, ...unit.split('/')), unit);
    if (!found) continue;
    const entry = held.get(found.key) || {kinds: new Set(), homes: new Set(), envs: new Map()};
    entry.kinds.add(found.kind);
    entry.homes.add(found.home);
    for (const [variable, value] of found.envs) entry.envs.set(variable, (entry.envs.get(variable) || new Set()).add(value));
    held.set(found.key, entry);
  }
  return held;
}

// CI's cold check (PIPT-134). A local build is refused at the first third-party crate the copy holds
// compiling again, whatever the reason, since nothing a local build does should change what CI
// built. CI's builds change what they build with the code: a pull request or a batch that changes a
// manifest, a feature, a profile or the flags compiles crates the copy holds in another form, which
// is warm work, not a cold copy. So CI judges each third-party unit once cargo has built it, by its
// fingerprint records (fingerprint/<kind>-<target>.json: features, profile, rustflags, the Cargo
// config's hash, rustc, the source's path, and each dependency's fingerprint hash) against the
// copy's units of the same crate, read when the copy was claimed (copyBaseline). It is cold, and the
// build is refused, when the copy built that crate under another CARGO_HOME; when it holds a unit
// with the same features and dependencies built with other rustflags or Cargo config, though this
// build's flags are ones the copy knows; when that unit's source path differs; or when cargo
// compiled again a unit the copy already held, with no dependency and no environment variable it
// reads changed. A version the copy never built, features or dependencies it never built the crate
// with, a profile, and a flags set new to the copy are the build's own change and pass.
//
// A fingerprint's u64s are read from its text, every digit kept (JSON.parse rounds them), and a
// dependency's is written as cargo names the hash in its file: its 8 bytes little-endian, in hex.
export const fingerprintHex = decimal => { let n = BigInt(decimal), hex = ''; for (let i = 0; i < 8; i++) { hex += (n & 255n).toString(16).padStart(2, '0'); n >>= 8n; } return hex; };
export function unitFingerprints(folder) {
  let names;
  try { names = fs.readdirSync(path.join(folder, 'fingerprint')); } catch { return []; }
  return names.filter(name => name.endsWith('.json')).flatMap(name => {
    try {
      const text = fs.readFileSync(path.join(folder, 'fingerprint', name), 'utf8'), json = JSON.parse(text);
      const number = key => text.match(new RegExp(`"${key}":(\\d+)`))?.[1] ?? null;
      let hash = null;
      try { hash = fs.readFileSync(path.join(folder, 'fingerprint', name.slice(0, -'.json'.length)), 'utf8').trim(); } catch { /* not finished */ }
      const deps = [...text.matchAll(/\[\d+,"[^"]*",(?:true|false),(\d+)\]/g)].map(match => fingerprintHex(match[1])).sort();
      return [{target: name.slice(0, -'.json'.length), hash, features: String(json.features ?? ''), profile: number('profile'), rustc: number('rustc'),
        config: number('config'), path: number('path'), kind: JSON.stringify(json.compile_kind ?? null), rustflags: JSON.stringify(json.rustflags ?? []), deps: deps.join(',')}];
    } catch { return []; }
  });
}
// What a copy held as CI claimed it. Listing its unit folders as it is claimed takes a moment (6,533
// in 0.17 s on upstairspc), reading them all much longer (26 s), so the list is taken then (claimed:
// {dir, units, started}) and the rest read only when a build first compiles a third-party crate,
// which a warm build never does. A unit whose records were written since the claim was built again
// by this run: its old records are gone, so it counts as held but not read. Returns every unit
// folder held (with its crate and fingerprints when it is a third-party crate's and still as it
// was), each crate's units, every fingerprint hash, and the flags sets its third-party units were
// built with.
export function copyBaseline({dir, units: listed = unitFolders(dir), started = Infinity}) {
  const units = new Map(), crates = new Map(), hashes = new Set(), flags = new Set();
  for (const unit of listed) {
    const folder = path.join(dir, ...unit.split('/'));
    let rewritten = false;
    try { rewritten = fs.readdirSync(path.join(folder, 'fingerprint')).some(name => fs.statSync(path.join(folder, 'fingerprint', name)).mtimeMs >= started); } catch { /* no records */ }
    if (rewritten) { units.set(unit, {rewritten: true}); continue; }
    const prints = unitFingerprints(folder);
    for (const print of prints) if (print.hash) hashes.add(print.hash);
    const crate = unitCrate(folder, unit);
    units.set(unit, crate && {...crate, prints});
    if (!crate) continue;
    for (const print of prints) flags.add(`${print.rustflags} ${print.config}`);
    if (!crates.has(crate.key)) crates.set(crate.key, []);
    crates.get(crate.key).push(unit);
  }
  return {dir, units, crates, hashes, flags};
}
// A third-party unit cargo just compiled (unit: its folder as units.mjs unitOf names it), judged
// against the copy's baseline: {crate, why} when it ran cold, else null.
export function judgeUnit(unit, baseline, env = process.env) {
  const folder = path.join(baseline.dir, ...unit.split('/')), crate = unitCrate(folder, unit);
  if (!crate) return null;
  const prints = unitFingerprints(folder), what = crate.key;
  const newDependency = prints.some(print => print.deps && print.deps.split(',').some(dep => !baseline.hashes.has(dep)));
  if (baseline.units.has(unit)) {
    // Compiled again in a folder the copy held: one a killed build left half-written, a dependency
    // built anew (a build script's run that read a changed variable) and a crate reading an
    // environment variable, whose value may have changed (its old one went with the old records:
    // prompt-links reads VERSION, which every release sets anew), are the build's own.
    const before = baseline.units.get(unit);
    if (baseline.unfinished?.has(unit) || newDependency || crate.envs.length || (before?.envs || []).some(([variable, value]) => value !== depValue(env[variable]))) return null;
    return {crate: what, why: `the copy held this very unit (${unit}), and cargo compiled it again with no dependency built anew: its sources changed under CARGO_HOME, or a file its build reads`};
  }
  const held = (baseline.crates.get(crate.key) || []).map(other => baseline.units.get(other)).filter(Boolean);
  if (!held.length) return null; // a version or commit the copy never built
  if (!held.some(other => samePath(other.home, crate.home))) return {crate: what, why: `the copy built it from CARGO_HOME ${[...new Set(held.map(other => other.home))].join(', ')} and this build uses ${crate.home}, so every crate compiles again`};
  for (const print of prints) {
    const same = held.flatMap(other => other.prints).filter(other => other.target === print.target && other.kind === print.kind && other.features === print.features && other.deps === print.deps && other.profile === print.profile);
    if (!same.length) continue; // features, dependencies or a profile it was never built with: the build's own change
    if (!same.some(other => other.rustflags === print.rustflags && other.config === print.config)) {
      if (!baseline.flags.has(`${print.rustflags} ${print.config}`)) continue; // flags new to the copy: the build's own change
      return {crate: what, why: `the copy holds it with these features and dependencies built with other rustflags or Cargo config (this build: ${print.rustflags}), flags the copy's other crates were built with`};
    }
    if (!same.some(other => other.path === print.path)) return {crate: what, why: 'the copy holds it with these features, dependencies and flags, built from a source at another path'};
  }
  return null;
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

// The copy CI's builds in this process are judged against: cache.mjs sets it ({dir, units,
// started}) as it claims a copy CI used before, and watchedCopy() reads its baseline when a build
// first needs it (units.mjs coldGuard); null when nothing is judged.
// The units a killed build left half-written (unfinishedUnit) are found as the copy is claimed, while
// the build starts (3 s for upstairspc's 6,533): cargo compiles one again in its folder, which is not
// cold.
let watched = null;
export const watchCopy = claimed => { watched = claimed && {...claimed, baseline: null, unfinished: unfinishedUnits(claimed.dir, claimed.units)}; };
export const watchedCopy = async () => {
  if (!watched) return null;
  if (!watched.baseline) {
    const began = Date.now();
    watched.baseline = {...copyBaseline(watched), unfinished: await watched.unfinished};
    console.error(`Cargo cold check: ${watched.baseline.units.size} unit folders, ${watched.baseline.crates.size} third-party crates read in ${((Date.now() - began) / 1000).toFixed(1)}s`);
  }
  return watched.baseline;
};
export async function unfinishedUnits(dir, units) {
  const found = new Set(), queue = [...units];
  await Promise.all(Array.from({length: 32}, async () => {
    for (let unit; (unit = queue.pop()) !== undefined;) {
      const records = path.join(dir, ...unit.split('/'), 'fingerprint');
      let names;
      try { names = await fs.promises.readdir(records); } catch { continue; }
      const sizes = new Map();
      for (const name of names.filter(hashRecord)) {
        try { sizes.set(name, (await fs.promises.stat(path.join(records, name))).size); } catch { sizes.set(name, 0); /* gone */ }
      }
      if (unfinishedRecords(names, name => sizes.get(name))) found.add(unit);
    }
  }));
  return found;
}

// Ends a process and everything it started. On Windows taskkill finds the tree by parent process,
// so a process started as it runs, or one whose parent had already ended, is missed; the command
// itself is ended either way.
export function killTree(child) {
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
