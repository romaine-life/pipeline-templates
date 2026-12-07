import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cacheRoot, capture, childEnvironment, currentRepository, hash, kept} from '../lib.mjs';
import {builds, recordingFilter, summarize, withMessages} from './units.mjs';
import {claimOf, claimText, exitWritten, outerCargoConfigs, outerConfigText, runWatched, subfoldersOf, unitFingerprints, unitFolders, watchCopy} from './cold.mjs';
export {unitFolders};

// Each run in a kept copy reports what its builds compiled (PIPT-117): cold builds went unseen,
// found only when Nelson read run times by hand, at least five times from 2026-12-05 on (batch 20's
// Windows group test compiled 2,430 crates in 26 minutes, ordos run 169). A build is cold when it
// compiled more than half its dependencies (the crates from a registry or git, not the run's own
// path crates, which change every run), or its folder is new; one that ran cold in a folder a run
// used before was expected warm, and is flagged. The report is a log line, a `CARGO_BUILD_V1
// <json>` line that strip-owner and anvil read, the step's `cargo-build` output, and the run's
// summary.
export function buildReport({crates, compiled, deps, depsCompiled}, {folder, existed}) {
  const state = !existed || depsCompiled * 2 > deps ? 'cold' : 'warm';
  return {state, expected: existed ? 'warm' : 'cold', compiled, crates, depsCompiled, deps, folder, existed};
}
export const reportText = r => `Cargo build ${r.state}: compiled ${r.compiled} of ${r.crates} crates (${r.depsCompiled} of ${r.deps} dependencies) in ${r.folder}${r.existed ? '' : ', a new folder'}`;
export function reportBuild(r, {env = process.env, log = console.log, quiet = console.error} = {}) {
  if (!r.crates) { quiet(`Cargo build: no crate built through the recorded runner in ${r.folder}`); return; }
  const text = reportText(r), json = JSON.stringify(r);
  log(text);
  log(`CARGO_BUILD_V1 ${json}`);
  const unexpected = r.state === 'cold' && r.expected === 'warm';
  if (unexpected) log(`::warning title=Cold Rust build::${text}, where a warm folder was expected`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `cargo-build=${json}\n`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${unexpected ? '**Cold where warm was expected.** ' : ''}${text}\n\n`);
}

// A copy's member clones (rust/members.mjs, PIPT-135): the group test's clones of the repositories
// it builds as path packages, kept beside the copy so their folders and file times hold from run to
// run, and used only while a run holds the copy. They sit at a short path, not inside the copy: a
// member's deepest file (ix/atuin's test fixtures) is 179 characters below its clone, which under a
// copy's folder passes Windows' 260-character limit. Named by the copy's repository, toolchain and
// name (a `.removing` copy's are its own), and removed with the copy (removeCopy, targetDirectory).
const bare = name => name.replace(/\.removing$/, '');
export const memberClones = (repo, toolchain, copy) => path.join(cacheRoot(), 'cargo-members', hash(`${repo}/${bare(toolchain)}/${bare(copy)}`).slice(0, 12));
// What a folder's removal takes along, removed by the same command so that a run claiming the copy
// next never finds its clones half gone: `node -e removeAll <dir>...`.
const removeAll = 'for (const dir of process.argv.slice(1)) require("node:fs").rmSync(dir, {recursive:true,force:true})';

export function targetDirectory(root, toolchain, job) {
  if (![toolchain, job].every(v => /^[\w.+-]+$/.test(v))) throw new Error('invalid Cargo cache key');
  const dir = path.join(root, toolchain, job);
  fs.mkdirSync(dir, {recursive: true});
  for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.name === toolchain) continue;
    const old = path.resolve(root, entry.name);
    if (path.dirname(old) !== path.resolve(root)) throw new Error('Cargo cleanup escaped its repository');
    // The old toolchain's copies' member clones go with it.
    const clones = subfolders(old).map(copy => memberClones(path.basename(root), entry.name, copy));
    try {
      if (process.platform === 'linux') {
        const result = spawnSync('flock', ['-n', '-x', `${old}.lock`, process.execPath, '-e', removeAll, old, ...clones], {stdio:'inherit'});
        if (result.error) throw result.error;
        if (result.status !== 0) console.log(`Cargo cache still in use: ${entry.name}`);
        continue;
      }
      const removing = old.endsWith('.removing') ? old : `${old}.removing`;
      if (old !== removing) fs.renameSync(old, removing);
      fs.rmSync(removing, {recursive: true});
      for (const folder of clones) fs.rmSync(folder, {recursive: true, force: true});
    } catch (error) { console.log(`Cargo cache still in use: ${entry.name} (${error.code})`); }
  }
  return dir;
}
// A job's build folder serves one run at a time. Cargo's lock covers a build, not reading its
// outputs after (rustdoc links the .rlibs there), so a run of the same job that overlaps it, from
// another pull request or a matrix entry, takes the next free copy, `<job>.2`, `<job>.3` and on,
// rather than waiting or reading a library another build is replacing (PIPT-91). The first
// copy is the job's usual folder, so a run with no overlap keeps its cache.
const busy = 75; // flock's exit code when another run holds the copy
export const copyName = (key, n) => n === 1 ? key : `${key}.${n}`;
const alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return true; // a claim still being written
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};
// Where jobs run as processes on the host (the Windows runner), a copy is claimed by creating
// `<copy>.claim` holding this process's id, removed when the process ends. A claim whose process
// is gone is renamed away first, so of two runs taking it over only one creates the new claim.
function claim(file) {
  for (;;) {
    try { fs.writeFileSync(file, String(process.pid), {flag: 'wx'}); return true; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = Number(fs.readFileSync(file, 'utf8')); } catch (read) { if (read.code === 'ENOENT') continue; throw read; }
      if (alive(owner)) return false;
      try { fs.renameSync(file, `${file}.${process.pid}.gone`); fs.rmSync(`${file}.${process.pid}.gone`); }
      catch (taken) { if (taken.code !== 'ENOENT') throw taken; }
    }
  }
}
const release = file => { try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.rmSync(file); } catch { /* already gone */ } };
export function claimCopy(dir, key) {
  fs.mkdirSync(dir, {recursive: true});
  for (let n = 1; ; n++) {
    const copy = copyName(key, n), file = path.join(dir, `${copy}.claim`);
    if (!claim(file)) continue;
    process.on('exit', () => release(file));
    return copy;
  }
}
// The build folders are bounded across every repository: a copy not used for two weeks is
// removed, and while the drive has less than 50 GB free, the least recently used copies go first
// until it has. A copy a run holds is left. Before this, nothing removed a repository's folders,
// and local checks named one per worktree, which filled nelsonpc's D: with 479 GB in 291 folders
// on 2026-12-05 (ORD-46). The floor is fixed, not a share of the drive: a tenth of upstairspc's
// 3.25 TB D: held 325 GB empty and was 11 GB from evicting warm copies on 2026-12-06, while warm
// caches are not evicted to save disk (kb warm-build-caches-not-size-limited; PIPT-115).
const unusedFor = 14 * 24 * 3600 * 1000;
export const freeFloor = 50 * 2 ** 30;
const lastUse = dir => { try { return fs.statSync(`${dir}.used`).mtimeMs; } catch { return fs.statSync(dir).mtimeMs; } };
const subfolders = dir => fs.readdirSync(dir, {withFileTypes: true}).filter(e => e.isDirectory()).map(e => e.name);
export const driveSpace = dir => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; };
export function removeCopy({repo, dir, copy}) {
  const clones = memberClones(repo, path.basename(path.dirname(dir)), copy);
  if (process.platform === 'linux') {
    // The lock file goes too, while still held, so its emptied folders can go; a run arriving
    // later makes a new one. The copy's member clones go under the same lock.
    const result = spawnSync('flock', ['-n', '-x', `${dir}.lock`, process.execPath, '-e',
      `${removeAll}; require("node:fs").rmSync(\`\${process.argv[1]}.lock\`, {force:true})`, dir, clones], {stdio: 'inherit'});
    if (result.error) throw result.error;
    if (result.status !== 0) return false;
  } else {
    const file = `${dir}.claim`;
    if (!claim(file)) return false;
    try {
      const removing = dir.endsWith('.removing') ? dir : `${dir}.removing`;
      if (removing !== dir) fs.renameSync(dir, removing);
      fs.rmSync(removing, {recursive: true});
      fs.rmSync(clones, {recursive: true, force: true});
    } catch (error) { console.log(`Cargo cache not removed: ${dir} (${error.code})`); return false; }
    finally { release(file); }
  }
  for (const file of [`${dir}.used`, `${dir}.uses.run`, usesFile(dir), `${dir}.cargo-home`]) fs.rmSync(file, {force: true});
  fs.rmSync(path.join(cacheRoot(), 'cargo-home', hash(`${repo}/${copy}`).slice(0, 12)), {recursive: true, force: true});
  for (const parent of [path.dirname(dir), path.dirname(path.dirname(dir))]) {
    try { fs.rmdirSync(parent); } catch { break; } // only once it is empty
  }
  return true;
}
export function boundCopies(root, {now = Date.now(), space = () => driveSpace(root), remove = removeCopy} = {}) {
  const copies = [];
  for (const repo of subfolders(root)) for (const toolchain of subfolders(path.join(root, repo)))
    for (const copy of subfolders(path.join(root, repo, toolchain))) {
      const dir = path.join(root, repo, toolchain, copy);
      copies.push({repo, copy, dir, used: copy.endsWith('.removing') ? 0 : lastUse(dir)});
    }
  copies.sort((a, b) => a.used - b.used);
  for (const copy of copies) {
    if (now - copy.used < unusedFor && space() >= freeFloor) break;
    if (remove(copy)) console.log(`Cargo cache removed: ${path.relative(root, copy.dir)}`);
  }
}
// Inside a copy, the units no recent run used are removed after each run (PIPT-116). Cargo keeps
// every unit it ever built (`<profile>/build/<package>/<unit hash>/`) and never removes one a later
// build stops using, so a copy grew with every lock and feature change: ordos's pull-request test
// copy on nelsonpc was 54 GB on 2026-12-06, with 105 unit folders of ordos itself. Each run records
// the units it used from cargo's messages (units.mjs; Windows keeps no access times, and cargo
// writes nothing for a fresh unit), and at its end, still holding the copy, keeps every unit the
// last 5 runs of each kind (its job: a pull request's test, a group test, a release) used within
// 7 days, and anything written during the run, and removes the rest. A run that recorded nothing
// (one that failed before building, or a build not run through units.mjs) sweeps nothing. The
// copy's runs are in `<copy>.uses.json`, newest first.
const sweepRuns = 5, sweepFor = 7 * 24 * 3600 * 1000;
const usesFile = dir => `${dir}.uses.json`;
// Every unit folder in a copy: cold.mjs unitFolders.
export function sweepCopy(dir, {kind, started, used, now = Date.now(), log = console.log}) {
  if (!used.length) return; // the report has said no crate was built through the recorder
  let runs = [];
  try { runs = JSON.parse(fs.readFileSync(usesFile(dir), 'utf8')); } catch { /* none yet, or unreadable: this run alone */ }
  const counts = new Map();
  runs = [{at: started, kind, units: [...new Set(used)]}, ...(Array.isArray(runs) ? runs : [])].filter(run => now - run.at < sweepFor && Array.isArray(run.units))
    .filter(run => { const n = (counts.get(run.kind) || 0) + 1; counts.set(run.kind, n); return n <= sweepRuns; });
  fs.writeFileSync(usesFile(dir), JSON.stringify(runs));
  const keep = new Set(runs.flatMap(run => run.units)), units = unitFolders(dir);
  let removed = 0;
  for (const unit of units) {
    if (keep.has(unit)) continue;
    const full = path.join(dir, ...unit.split('/'));
    try {
      if (fs.statSync(full).mtimeMs >= started) continue; // written during this run
      fs.rmSync(full, {recursive: true});
      removed++;
    } catch (error) { log(`Cargo sweep: ${unit} not removed (${error.code})`); }
  }
  log(`Cargo sweep: removed ${removed} of ${units.length} unit folders that the copy's last runs didn't use (${keep.size} kept for ${runs.length} runs)`);
}
// Cargo's home for a build that mustn't use the runner's own: anvil's prebuild, whose plan holds
// crates at predicted tags, which never enter the runner's shared caches (release/group.mjs,
// PIPT-103). Cargo's record of whether a crate is up to date names the crate's source by its path
// under the home, so the home's path must not change between builds: one made new for each run
// recompiled every third-party crate every time (ORD-42). It is one home on the PC,
// <cache root>/cargo-home/plans, for every repository and copy. Until 2026-12-06 it was one per
// copy (<12 hex of repository and copy>), so a new repository, a renamed one (the world's move from
// ordos/ to ix/) or a new copy compiled every crates.io crate again, and no copy could be seeded
// from another repository's (seedCopy). Sharing it is safe: cargo locks a home's package cache
// while it fetches and resolves, as for the runner's home every job shares; its checkouts are named
// by commit; and a plan's fetch of a predicted tag replaces whatever the last plan held there. It
// sits at a short path, not inside a copy's folder: cargo's git checkouts under a home that deep
// pass Windows' 260-character limit ("path too long", read 2026-12-05 on upstairspc). It reads the
// registry as the runner's home does: that home's config.toml, written when it differs.
export function cargoHomeFor(env = process.env) {
  const home = kept('cargo-home/plans');
  const config = path.join(env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'config.toml'), own = path.join(home, 'config.toml');
  if (fs.existsSync(config)) {
    const text = fs.readFileSync(config);
    if (!fs.existsSync(own) || !fs.readFileSync(own).equals(text)) fs.writeFileSync(own, text);
  } else fs.rmSync(own, {force: true});
  return home;
}
// The runner's own CARGO_HOME, which CI's jobs build with unless they name another.
export const runnerHome = (env = process.env) => path.resolve(env.CARGO_HOME || path.join(os.homedir(), '.cargo'));
// The CARGO_HOME a copy's last run built with, which every run records (`<copy>.cargo-home`); null
// when none has.
export function recordedHome(dir) {
  try { return fs.readFileSync(`${dir}.cargo-home`, 'utf8').trim() || null; } catch { return null; }
}
// A home cargo can build with: a folder this process can write in (cargo locks and fills it).
export function homeUsable(home) {
  try {
    if (!fs.statSync(home).isDirectory()) return 'not a folder';
    const probe = path.join(home, `.cache-mjs-probe-${process.pid}`);
    fs.writeFileSync(probe, ''); fs.rmSync(probe);
    return null;
  } catch (error) { return error.code === 'ENOENT' ? 'missing' : `not writable (${error.code})`; }
}
// A local build (exec) builds with the CARGO_HOME its copy records, the one CI's jobs on this PC
// build it with, whatever the caller's environment says (PIPT-126). A crate's source path under
// CARGO_HOME is in cargo's record of whether it is up to date, so a build under another home
// rebuilds every third-party unit in the copy, and CI's next job there rebuilds them all again:
// on 2026-12-06 a local build on upstairspc, told to set CI_CARGO_HOME_BESIDE, built ix/ix's PR
// test copy under the prebuild home (cargoHomeFor) while CI's jobs there use upstairspc's
// ~/.cargo, and ix/ix run 273 recompiled every crates.io crate. A copy no run has recorded takes
// the runner's home, as CI's test and release jobs do. When the copy's home can't be used here
// (gone, or not writable by this account), the build is refused rather than run under another,
// the error naming both homes. Returns {home, would}: would is the home the environment named.
export function execHome(dir, env = process.env, usable = homeUsable) {
  const would = env.CI_CARGO_HOME_BESIDE === '1' ? path.join(cacheRoot(), 'cargo-home', 'plans') : runnerHome(env);
  const recorded = recordedHome(dir), home = recorded || runnerHome(env);
  const problem = usable(home);
  if (problem) {
    const error = new Error(`cache.mjs: refused: ${path.basename(dir)} is built with CARGO_HOME ${home}${recorded ? ', as its last run recorded,' : ''} which is ${problem} here; this environment would have used ${would}, under which every crate the copy holds compiles again, for CI's next run there too`);
    error.code = 'COPY_HOME';
    throw error;
  }
  return {home, would};
}
// The crate names a workspace's Cargo.lock lists, from the nearest one at or above dir; empty when
// there is none.
export function lockPackages(dir = process.cwd()) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const lock = path.join(at, 'Cargo.lock');
    if (fs.existsSync(lock)) return new Set([...fs.readFileSync(lock, 'utf8').matchAll(/^name = "([^"]+)"\r?$/gm)].map(m => m[1]));
    if (path.dirname(at) === at) return new Set();
  }
}
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const unitCrate = unit => unit.split('/').at(-2);

// What a copy's builds are built with beyond its CARGO_HOME (PIPT-126, seed-donors): the rustflags
// cargo gives the build's units and the profile settings, as the build in cwd will read them. A
// unit's fingerprint holds both, so a unit built under other flags or profiles compiles again: on
// 2026-12-07 a new romaine-life repository's first copy on upstairspc was seeded from ix-ix's, built
// with the world's rustflags (ix/ix's .cargo/config.toml: +crt-static, windows_slim_errors), every
// unit compiled again and cold.mjs stopped the build at proc-macro2. Each run records it beside its
// copy (`<copy>.build-config`), and seeding takes a donor only when its record, or for a copy no run
// has recorded the rustflags in its units' fingerprints, match (seedDonors).
//
// Cargo's rustflags, as it picks them: CARGO_ENCODED_RUSTFLAGS, else RUSTFLAGS, else every
// target.<triple> and matching target.'cfg(...)' table's rustflags (and CARGO_TARGET_<TRIPLE>_
// RUSTFLAGS) across its configs, else build.rustflags (and CARGO_BUILD_RUSTFLAGS). The configs are
// every .cargo/config.toml (or .cargo/config) from cwd up to the drive's root, then CARGO_HOME's.
// The profiles are the workspace manifest's [profile] tables (the Cargo.toml beside its lock), the
// configs' and any CARGO_PROFILE_* variable. Returns {rustflags, profiles, repository}; profiles is
// canonical JSON, so two records compare as text.
const canonical = value => JSON.stringify(value, (key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const flagList = value => Array.isArray(value) ? value.map(String) : typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : [];
// The key = value entries of a TOML file, each as its full dotted path (table and key, quotes
// taken off) and its value: a string, an array of strings, or any other value as its text with the
// spaces outside strings taken out. Enough for the Cargo settings read here; cache.mjs imports no
// package (the hub's remote-build carries it to PCs with no node_modules), so no TOML library.
export function tomlEntries(text) {
  const entries = [];
  let table = [], i = 0;
  const space = () => { for (;;) { while (i < text.length && /[ \t\r\n]/.test(text[i])) i++; if (text[i] !== '#') return; while (i < text.length && text[i] !== '\n') i++; } };
  const string = () => {
    const quote = text[i], triple = text.startsWith(quote.repeat(3), i);
    const end = triple ? quote.repeat(3) : quote;
    i += end.length;
    let out = '';
    while (i < text.length && !text.startsWith(end, i)) {
      if (quote === '"' && text[i] === '\\') {
        const c = text[i + 1];
        if (c === 'u' || c === 'U') { const n = c === 'u' ? 4 : 8; out += String.fromCodePoint(parseInt(text.slice(i + 2, i + 2 + n), 16)); i += 2 + n; continue; }
        out += {n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\'}[c] ?? c; i += 2; continue;
      }
      out += text[i++];
    }
    i += end.length;
    return triple ? out.replace(/^\r?\n/, '') : out;
  };
  const key = () => {
    const parts = [];
    for (;;) {
      space();
      if (text[i] === '"' || text[i] === "'") parts.push(string());
      else { const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i)); if (!m) throw new Error(`TOML: a key expected at ${i}`); parts.push(m[0]); i += m[0].length; }
      space();
      if (text[i] !== '.') return parts;
      i++;
    }
  };
  const value = () => {
    space();
    if (text[i] === '"' || text[i] === "'") return string();
    if (text[i] === '[' || text[i] === '{') {
      const close = text[i] === '[' ? ']' : '}', items = [];
      let raw = text[i++], strings = close === ']';
      for (;;) {
        space();
        if (text[i] === close) { i++; break; }
        if (text[i] === ',') { i++; raw += ','; continue; }
        if (close === '}') { raw += key().join('.'); space(); i++; raw += '='; space(); }
        const quoted = text[i] === '"' || text[i] === "'", item = value();
        items.push(item);
        if (!quoted) strings = false;
        raw += quoted || typeof item !== 'string' ? JSON.stringify(item) : item;
        if (i >= text.length) throw new Error('TOML: an unclosed array or table');
      }
      return strings ? items : `${raw}${close}`;
    }
    const m = /^[^,\]}\r\n#]+/.exec(text.slice(i));
    i += m ? m[0].length : 0;
    return m ? m[0].trim() : '';
  };
  for (;;) {
    space();
    if (i >= text.length) return entries;
    if (text[i] === '[') {
      const array = text[i + 1] === '[';
      i += array ? 2 : 1;
      table = key();
      i += array ? 2 : 1;
      continue;
    }
    const name = key();
    if (text[i] !== '=') throw new Error(`TOML: '=' expected after ${name.join('.')}`);
    i++;
    entries.push({path: [...table, ...name], value: value()});
  }
}
const entryValue = (entries, ...want) => entries.filter(e => e.path.length === want.length && e.path.every((p, n) => p === want[n])).at(-1)?.value;
// A cfg(...) expression against `rustc --print cfg`'s lines (`windows`, `target_os="windows"`).
export function cfgMatches(expression, cfg) {
  const inner = expression.trim().match(/^cfg\((.*)\)$/s);
  if (!inner) return false;
  const tokens = inner[1].match(/"(?:[^"\\]|\\.)*"|[A-Za-z_]\w*|[(),=]/g) || [];
  let at = 0;
  const next = () => tokens[at++];
  const term = () => {
    const name = next();
    if (['all', 'any', 'not'].includes(name) && tokens[at] === '(') {
      next();
      const parts = [];
      while (tokens[at] !== ')') { parts.push(term()); if (tokens[at] === ',') next(); if (at >= tokens.length) throw new Error(`unclosed cfg: ${expression}`); }
      next();
      return name === 'all' ? parts.every(Boolean) : name === 'any' ? parts.some(Boolean) : !parts[0];
    }
    if (tokens[at] === '=') { next(); return cfg.has(`${name}=${next()}`); }
    return cfg.has(name);
  };
  return tokens.length ? term() : false;
}
const rustcTarget = target => {
  const run = args => { const r = spawnSync('rustc', args, {encoding: 'utf8'}); if (r.status !== 0) throw new Error(`rustc ${args.join(' ')} failed`); return r.stdout; };
  const triple = target || run(['-vV']).match(/^host: (\S+)/m)[1];
  return {triple, cfg: () => new Set(run(['--print', 'cfg', '--target', triple]).split(/\r?\n/).filter(Boolean))};
};
export function cargoConfigFiles(cwd, home) {
  const files = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const cargo = path.join(dir, '.cargo');
    if (!samePath(cargo, home)) for (const name of ['config.toml', 'config']) {
      const file = path.join(cargo, name);
      try { if (fs.statSync(file).isFile()) { files.push(file); break; } } catch { /* none here */ }
    }
    if (path.dirname(dir) === dir) break;
  }
  const own = path.join(home, 'config.toml');
  if (fs.existsSync(own)) files.push(own);
  return files.reverse(); // least precedence first, as cargo joins their arrays
}
export function buildConfig({cwd = process.cwd(), env = process.env, home = runnerHome(env), repository = null, target = rustcTarget} = {}) {
  const configs = cargoConfigFiles(cwd, home).map(file => tomlEntries(fs.readFileSync(file, 'utf8')));
  let rustflags;
  if (env.CARGO_ENCODED_RUSTFLAGS !== undefined) rustflags = env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean);
  else if (env.RUSTFLAGS !== undefined) rustflags = flagList(env.RUSTFLAGS);
  else {
    const built = env.CARGO_BUILD_TARGET || configs.map(c => entryValue(c, 'build', 'target')).filter(v => typeof v === 'string').at(-1) || null;
    const tables = configs.flatMap(c => c.filter(e => e.path.length === 3 && e.path[0] === 'target' && e.path[2] === 'rustflags').map(e => [e.path[1], e.value]));
    let host = null, cfg = null;
    const machine = () => host || (host = target(built));
    rustflags = [];
    for (const [key, flags] of tables) {
      const applies = key.startsWith('cfg(') ? cfgMatches(key, cfg || (cfg = machine().cfg())) : key === machine().triple;
      if (applies) rustflags.push(...flagList(flags));
    }
    if (Object.keys(env).some(name => /^CARGO_TARGET_.+_RUSTFLAGS$/.test(name))) {
      const variable = env[`CARGO_TARGET_${machine().triple.toUpperCase().replace(/[-.]/g, '_')}_RUSTFLAGS`];
      if (variable !== undefined) rustflags.push(...flagList(variable));
    }
    if (!rustflags.length) rustflags = [...configs.flatMap(c => flagList(entryValue(c, 'build', 'rustflags'))), ...flagList(env.CARGO_BUILD_RUSTFLAGS)];
  }
  let manifest = null;
  for (let dir = path.resolve(cwd), first = null; ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'Cargo.toml');
    if (!first && fs.existsSync(file)) first = file;
    if (fs.existsSync(path.join(dir, 'Cargo.lock'))) { manifest = fs.existsSync(file) ? file : first; break; }
    if (path.dirname(dir) === dir) { manifest = first; break; }
  }
  // Each profile setting as `profile.<path>=<value>`, in file order.
  const profileOf = entries => entries.filter(e => e.path[0] === 'profile').map(e => `${e.path.join('.')}=${JSON.stringify(e.value)}`);
  const profiles = {
    manifest: manifest ? profileOf(tomlEntries(fs.readFileSync(manifest, 'utf8'))) : [],
    config: configs.flatMap(profileOf),
    env: Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('CARGO_PROFILE_'))),
  };
  return {rustflags, profiles: canonical(profiles), repository};
}
export const recordedConfig = dir => { try { return JSON.parse(fs.readFileSync(`${dir}.build-config`, 'utf8')); } catch { return null; } };
const sameFlags = (a, b) => canonical([...a].sort()) === canonical([...b].sort());
// The rustflags a copy no run has recorded was built with, from its units' fingerprints: every
// distinct set, read from up to `sample` units spread across them, stopping at the first set that
// isn't `want` or empty. Empty sets are a --target build's host units (build scripts, proc-macros),
// which cargo gives no rustflags.
function fingerprintFlags(donor, units, want, sample = 400) {
  const flags = new Set(), step = Math.max(1, Math.floor(units.length / sample)), wanted = canonical([...want].sort());
  for (let i = 0; i < units.length; i += step) {
    for (const print of unitFingerprints(path.join(donor, ...units[i].split('/')))) {
      const set = canonical(JSON.parse(print.rustflags).sort());
      flags.add(set);
      if (set !== '[]' && set !== wanted) return flags;
    }
  }
  return flags;
}
// Why a donor's units weren't built as the new copy's will be, or null when they were.
export function configMismatch(donor, units, config) {
  if (!config) return "this build's own rustflags and profiles couldn't be read";
  const recorded = recordedConfig(donor);
  if (recorded) {
    if (!sameFlags(recorded.rustflags || [], config.rustflags)) return `built with rustflags ${JSON.stringify(recorded.rustflags)}, this build ${JSON.stringify(config.rustflags)}`;
    if (recorded.profiles !== config.profiles) return 'built with other profile settings';
    return null;
  }
  const flags = fingerprintFlags(donor, units, config.rustflags), wanted = canonical([...config.rustflags].sort());
  if (!flags.size) return 'no build config recorded and no fingerprint to read it from';
  const other = [...flags].find(set => set !== '[]' && set !== wanted);
  if (other) return `its units were built with rustflags ${other}, this build ${JSON.stringify(config.rustflags)}`;
  if (wanted !== '[]' && !flags.has(wanted)) return `its units were built with no rustflags, this build ${JSON.stringify(config.rustflags)}`;
  return null;
}
// The copies on this PC a new copy could start from, best first: the same job's copies (its key,
// any `.N`) under the same toolchain in any repository, not built with another CARGO_HOME (the
// `<copy>.cargo-home` a run records, when there is one) nor with other rustflags or profiles than
// this build's (config, buildConfig: the copy's `.build-config` record, else its fingerprints),
// ranked same organization first (the repository's owner), then by how many of the lock's crates
// they hold units of, then by last use. Each copy passed over for its config is added to `passed`
// ({donor, why}).
export function seedDonors(root, {toolchain, copy, dest, home, packages, config, passed = []}) {
  const key = copy.replace(/\.\d+$/, ''), found = [];
  const owner = config?.repository ? config.repository.split('/')[0] : null, folderOwner = owner && `${owner.replace(/[^\w.-]/g, '-')}-`;
  for (const repo of subfoldersOf(root)) {
    const dir = path.join(root, repo, toolchain);
    for (const name of subfoldersOf(dir)) {
      const donor = path.join(dir, name);
      if (name.endsWith('.removing') || name.replace(/\.\d+$/, '') !== key || samePath(donor, dest)) continue;
      let built = null;
      try { built = fs.readFileSync(`${donor}.cargo-home`, 'utf8').trim(); } catch { /* not recorded */ }
      if (built && !samePath(built, home)) continue;
      const units = unitFolders(donor).filter(unit => !packages.size || packages.has(unitCrate(unit)));
      if (!units.length) continue;
      const why = configMismatch(donor, units, config);
      if (why) { passed.push({donor, why}); continue; }
      const recorded = recordedConfig(donor)?.repository;
      const sameOrg = Boolean(owner) && (recorded ? recorded.split('/')[0] === owner : repo.startsWith(folderOwner));
      found.push({donor, units, crates: new Set(units.map(unitCrate)).size, used: lastUse(donor), sameOrg});
    }
  }
  return found.sort((a, b) => b.sameOrg - a.sameOrg || b.crates - a.crates || b.used - a.used);
}
// A copy that holds no units starts from the best warm copy on the PC rather than from cold
// (seedDonors): a new repository, a renamed one (the world's move from ordos/ to ix/ left each ix-*
// folder empty beside its warm ordos-* one) or a new copy of a job. The donor's units of the crates
// the lock names are copied in, timestamps kept, while the donor is held as a run holds it (its
// claim, or flock), so no build changes it mid-copy; the donor's ledger and recorded CARGO_HOME
// come too. Cargo finds those units fresh: a third-party crate's record names its source by its
// path under CARGO_HOME, which is the same for every copy on the PC (cargoHomeFor), and the build
// folder's own paths are kept relative to it. The copy's first run then sweeps what it didn't use
// (sweepCopy). The best donor, when another run holds it, is waited for up to `wait` (10 minutes):
// a copy once seeded is never seeded again, so settling for a weaker donor would keep it from the
// best one for good (seen 2026-12-06: ix/launcher's first copy on nelsonpc took ordos-starship's 276
// crates while ordos-ordos's, holding nearly all of them, was held). Any other donor that is busy,
// or one that fails to copy, is passed over, the copy emptied again. Only a copy built with this
// build's rustflags and profiles (config, buildConfig) is a donor; when none is, nothing is seeded,
// and the log says which were passed over and why: the copy's first build is then a first fill,
// not a cold copy. Returns the donor, or null.
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function seedCopy(dest, {root, toolchain, copy, home, config, packages = lockPackages(), wait = 10 * 60 * 1000, log = console.error}) {
  if (unitFolders(dest).length) return null;
  const passed = [], donors = seedDonors(root, {toolchain, copy, dest, home, packages, config, passed});
  for (const {donor, why} of passed) log(`Cargo cache: ${donor} passed over as a seed: ${why}`);
  if (!donors.length) log(`Cargo cache not seeded: no copy of ${copy.replace(/\.\d+$/, '')} on this PC ${passed.length ? `was built with this build's rustflags ${JSON.stringify(config?.rustflags ?? null)} and profiles` : 'holds units of its crates'}, so this build is ${path.basename(dest)}'s first fill`);
  for (const [i, {donor, units, crates}] of donors.entries()) {
    const patience = i === 0 ? wait : 0, started = Date.now();
    try {
      if (process.platform === 'linux') {
        const hold = patience ? ['-w', String(Math.ceil(patience / 1000))] : ['-n'];
        const result = spawnSync('flock', [...hold, '-E', String(busy), '-s', `${path.dirname(donor)}.lock`, 'flock', ...hold, '-E', String(busy), '-x', `${donor}.lock`,
          'cp', '-a', '--parents', '-t', dest, '--', ...units], {cwd: donor, stdio: 'inherit'});
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(result.status === busy ? 'in use' : `cp exited ${result.status}`);
      } else {
        const file = `${donor}.claim`;
        let held = claim(file);
        if (!held && patience) log(`Cargo cache: waiting up to ${patience / 60000} minutes for ${donor}, which another run holds, to seed from it`);
        while (!held && Date.now() - started < patience) { pause(Math.max(1, Math.min(5000, started + patience - Date.now()))); held = claim(file); }
        if (!held) throw new Error('in use');
        try { for (const unit of units) fs.cpSync(path.join(donor, ...unit.split('/')), path.join(dest, ...unit.split('/')), {recursive: true, preserveTimestamps: true}); }
        finally { release(file); }
      }
      for (const side of ['crates', 'cargo-home']) if (fs.existsSync(`${donor}.${side}`)) fs.copyFileSync(`${donor}.${side}`, `${dest}.${side}`);
      log(`Cargo cache seeded from ${donor}: ${units.length} units of ${crates} crates, ${((Date.now() - started) / 1000).toFixed(0)}s with any wait`);
      return donor;
    } catch (error) {
      log(`Cargo cache not seeded from ${donor} (${error.message})`);
      for (const entry of fs.readdirSync(dest)) fs.rmSync(path.join(dest, entry), {recursive: true, force: true});
    }
  }
  return null;
}
// A repository's folder is named for the repository, never the folder a check runs in, so every
// worktree of a repository builds in the same warm copies CI does (ORD-46, AHT-233). A job's copy
// is keyed by its job and platform; a caller whose job name says nothing of what it builds (the
// group test, rust/group.mjs, which takes its repository's pull-request test copy) names its own.
export function cargoCache(job, toolchain = capture('rustc', ['--version']).replace(/[^\w.+-]/g, '-'), ownKey = null, {exec = false} = {}) {
  const repo = currentRepository().replace(/[^\w.-]/g, '-');
  if (process.env.CI_CARGO_LOCKED !== '1') boundCopies(kept('cargo-target'));
  const root = kept(`cargo-target/${repo}`);
  const key = ownKey || (process.env.GITHUB_JOB ? `${process.env.GITHUB_JOB}-${process.platform}` : job);
  if (process.platform === 'linux' && process.env.CI_CARGO_LOCKED !== '1') {
    // Runs on Linux are in containers, so a copy is held with flock, whose lock ends with the run:
    // shared on the toolchain (the cleanup above leaves it) and exclusive on the copy.
    targetDirectory(root, toolchain, key);
    for (let n = 1; ; n++) {
      const copy = copyName(key, n);
      const result = spawnSync('flock', ['-n', '-s', path.join(root, `${toolchain}.lock`),
        'flock', '-n', '-E', String(busy), '-x', path.join(root, toolchain, `${copy}.lock`), process.execPath, ...process.argv.slice(1)],
        {stdio: 'inherit', env: {...process.env, CI_CARGO_LOCKED: '1', CI_CARGO_COPY: copy}});
      if (result.error) throw result.error;
      if (result.status !== busy) process.exit(result.status ?? 1);
      console.log(`Cargo cache ${copy} is in use by another run; taking the next copy`);
    }
  }
  const copy = process.env.CI_CARGO_COPY || (process.platform === 'linux' ? key : claimCopy(path.join(root, toolchain), key));
  const shared = targetDirectory(root, toolchain, copy);
  // A local build (exec) takes the copy's own recorded home, whatever its environment says.
  let home;
  if (exec) {
    const chosen = execHome(shared);
    home = chosen.home;
    if (!samePath(home, chosen.would)) console.error(`cache.mjs: building with ${copy}'s CARGO_HOME ${home}, as CI's jobs here do, not ${chosen.would}, which this environment named`);
    if (samePath(home, path.join(cacheRoot(), 'cargo-home', 'plans'))) cargoHomeFor(); // its registry config, as the prebuild writes it
    delete process.env.CI_CARGO_HOME_BESIDE; // so nothing the command starts switches home again
  } else home = process.env.CI_CARGO_HOME_BESIDE === '1' ? cargoHomeFor() : runnerHome();
  // What its builds are built with, which seeding matches donors against (seedDonors).
  let config = null;
  try { config = buildConfig({home, repository: currentRepository()}); }
  catch (error) { console.error(`Cargo cache: this build's rustflags and profiles couldn't be read (${error.message}), so no copy seeds it and none is recorded`); }
  const seeded = seedCopy(shared, {root: kept('cargo-target'), toolchain, copy, home, config});
  const existed = seeded !== null || fs.existsSync(`${shared}.used`); // a run used this copy before, or a warm one seeded it
  fs.writeFileSync(`${shared}.used`, ''); // its time is the copy's last use
  // CI's builds in a copy a run used before are judged as they compile (cold.mjs judgeUnit,
  // PIPT-134) against what it holds now; a new copy nothing seeded is a first fill, and
  // CI_ALLOW_COLD lets a deliberate rebuild through.
  if (process.env.RUNNER_TEMP && !exec && existed) {
    if (process.env.CI_ALLOW_COLD) console.error(`Cargo cold check off in ${copy}: CI_ALLOW_COLD (${process.env.CI_ALLOW_COLD})`);
    else {
      const units = unitFolders(shared);
      watchCopy({dir: shared, units, started: Date.now()});
      console.error(`Cargo cold check on in ${copy}: ${units.length} unit folders held; a third-party crate compiled is judged against them`);
    }
  }
  // The job count its builds use, said once: the environment's, else outside CI 4 (lib.mjs
  // childEnvironment), else every core the job sees (PIPT-118, PIPT-126).
  const jobs = childEnvironment().CARGO_BUILD_JOBS;
  console.error(`Cargo builds in ${copy} at -j ${jobs || `${os.availableParallelism()} (every core)`}`);
  // What this run's builds compile is recorded here (units.mjs) and reported at its end, before
  // the claim is released (claimCopy's own exit handler), warm or cold (PIPT-117).
  const record = `${shared}.uses.run`, started = Date.now();
  fs.writeFileSync(record, '');
  process.env.CI_CARGO_USES = record;
  process.prependListener('exit', () => {
    let summary;
    try { summary = summarize(fs.readFileSync(record, 'utf8')); reportBuild(buildReport(summary, {folder: shared, existed})); }
    catch (error) { console.log(`Cargo build report failed: ${error.message}`); }
    // Then the units no recent run used go (sweepCopy, PIPT-116).
    try { if (summary) sweepCopy(shared, {kind: job, started, used: summary.units}); } catch (error) { console.log(`Cargo sweep failed: ${error.message}`); }
  });
  if (exec || process.env.CI_CARGO_HOME_BESIDE === '1') process.env.CARGO_HOME = home;
  // The CARGO_HOME the copy's builds use, which seeding reads to pass over a donor built from
  // another (seedDonors): its crates' recorded sources name that home, so they'd all compile again.
  fs.writeFileSync(`${shared}.cargo-home`, home);
  // And its rustflags and profiles, read the same way: a copy whose builds use others is no donor.
  if (config) fs.writeFileSync(`${shared}.build-config`, JSON.stringify(config));
  else fs.rmSync(`${shared}.build-config`, {force: true});
  // In CI the binaries and their dependency lists come out into this job's own temporary folder;
  // the compiled crates stay in the kept copy (Cargo's build-dir).
  if (process.env.RUNNER_TEMP) {
    process.env.CARGO_BUILD_BUILD_DIR = shared;
    process.env.CARGO_TARGET_DIR = path.join(process.env.RUNNER_TEMP, 'cargo-target');
  } else if (exec) {
    // A local build's too, into a folder of its own outside the copies (localOutputs): its outputs
    // in the copy were read as CI's. A build at 2026-12-06 23:47 left ordos.exe, its data and its
    // crash helper in ix/ix's release copy, which every world release then published (ORD-97).
    process.env.CARGO_BUILD_BUILD_DIR = shared;
    process.env.CARGO_TARGET_DIR = localOutputs(repo, toolchain, copy);
  } else process.env.CARGO_TARGET_DIR = shared;
  // The copy held, and the folder its member clones are kept in while it is (memberClones).
  return {copy, dir: shared, members: memberClones(repo, toolchain, copy)};
}

// Where a local build (exec) puts its binaries: kept per copy, but under cargo-local-out, not
// cargo-target, whose every folder is a copy to claim, seed from or remove (boundCopies).
export const localOutputs = (repo, toolchain, copy) => kept(`cargo-local-out/${repo}/${toolchain}/${copy}`);

// The pull request's test job's copy (rust/ci.yml check-test-windows and check-test-linux): what
// the PR test and the group test name in every run, and a local build's copy unless it names its own.
export const testCopy = (os = process.platform === 'win32' ? 'windows' : 'linux') => `check-test-${os}-${process.platform}`;

// Any local build in the PC's one warm copy (PIPT-126): `node suites/rust/cache.mjs exec [--key
// <copy>] [--allow-cold "<reason>"] -- <command> [args...]` claims the repository's copy (the PR
// test's unless --key names another) as CI claims it, runs the command with Cargo's build-dir on it
// and its outputs in a folder of its own (localOutputs), and exits with its status, the claim
// released. Where the PC is a
// Windows runner it is CI's own copy (lib.mjs cacheRoot); on Linux the claim is flock's, as in a
// container. For a build an agent runs by hand or through a helper (the hub's remote-build), which
// otherwise each kept a folder of their own and started cold. A cold build is refused (cold.mjs,
// PIPT-127): the moment it compiles a third-party crate the copy holds, it is killed (exit 3) and
// the reason printed; --allow-cold lets a deliberate first fill through. It builds with the
// CARGO_HOME the copy records, or exits 4 naming it when that home can't be used here (execHome).
// --shell-env <VAR> runs the command line held in that environment variable through the shell
// (cmd on Windows), exactly as written: how the hub's remote-build hands over its command.
export function execArgs(args, env = process.env) {
  let key = null, allowCold = null, shellEnv = null, i = 0;
  for (;;) {
    if (args[i] === '--key') { key = args[i + 1]; i += 2; }
    else if (args[i] === '--allow-cold') { allowCold = args[i + 1]; i += 2; }
    else if (args[i] === '--shell-env') { shellEnv = args[i + 1]; i += 2; }
    else break;
  }
  if ((key !== null && !/^[\w.+-]+$/.test(key || '')) || (allowCold !== null && !String(allowCold || '').trim())) throw new Error(execUsage);
  if (shellEnv) {
    if (i < args.length || !env[shellEnv]) throw new Error(execUsage);
    return {key: key || testCopy(), allowCold, command: {shell: env[shellEnv]}};
  }
  if (args[i] !== '--' || args.length <= i + 1) throw new Error(execUsage);
  return {key: key || testCopy(), allowCold, command: args.slice(i + 1)};
}
// A cargo build exec runs as CI's suites run theirs (units.mjs cargoRecorded): cargo's messages on
// stdout go to the run's record (CI_CARGO_USES) and everything else through, so the run's report
// and its sweep see the units it used. Until PIPT-132 exec ran cargo bare, recorded nothing and
// swept nothing: nelsonlaptop's ix/ix copy, used only by local builds, kept every unit any of them
// ever made (7,465 folders on 2026-12-07). A command line through the shell (--shell-env) or a
// command that isn't a cargo build runs as written.
export function execRecorded(command, env = process.env) {
  if (!Array.isArray(command) || !/^cargo(\.exe)?$/i.test(path.basename(command[0])) || !builds(command.slice(1), env)) return {command, stdout: null};
  return {command: [command[0], ...withMessages(command.slice(1))], stdout: recordingFilter(env)};
}
const execUsage ='usage: cache.mjs exec [--key <copy>] [--allow-cold "<reason>"] (-- <command> [args...] | --shell-env <VAR>)';
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== 'exec') throw new Error(execUsage);
  const {key, allowCold, command} = execArgs(process.argv.slice(3));
  // A build that would read a Cargo config above its checkout is refused before a copy is claimed
  // or seeded for it (PIPT-132): runWatched refuses it too, but only after the claim, which when CI
  // holds the copy takes the next one and fills it from the warm one first.
  const outer = outerCargoConfigs();
  if (outer.length) { console.error(outerConfigText(outer)); process.exit(3); }
  try { cargoCache(`local-${process.platform}`, undefined, key, {exec: true}); }
  catch (error) { if (error.code !== 'COPY_HOME') throw error; console.error(error.message); process.exit(4); }
  const claim = claimOf(process.env.CARGO_BUILD_BUILD_DIR || process.env.CARGO_TARGET_DIR);
  console.error(claimText(claim));
  const allowed = allowCold || process.env.CI_ALLOW_COLD || null;
  if (allowed) console.error(`cache.mjs: a cold build is allowed here: ${allowed}`);
  // The job's caps, as every suite command has them: outside CI each build tool keeps to 4 jobs
  // unless the environment says otherwise (lib.mjs childEnvironment; nelsonpc is a gaming PC).
  const env = childEnvironment(), recorded = execRecorded(command, env);
  // It exits once the build has ended, its report and sweep run and the copy released (exitWritten),
  // even while a process the build started lives on.
  exitWritten(await runWatched(recorded.command, {claim, allowCold: allowed, env, stdout: recorded.stdout}));
}
