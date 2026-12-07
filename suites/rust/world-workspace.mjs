// The world batch's members tested as one Cargo workspace (PIPT-119). Each member is its own
// workspace, and testing them one after another rebuilt every crate they share in each one's
// feature set, with the runner idle between (batch 20: 26 members, 810 s on Windows). What ships
// is the root's one executable, built from one tree with every member's features unified, so the
// members are tested the same way: one workspace above their clones whose members are every
// package of every member's own workspace, with the world's Cargo.lock, the batch's crates patched
// in, and the root's own Cargo config. It is built once, then each member's tests run on that
// build, so each keeps its own pass or fail.
//
// A member's clone stops being a workspace of its own: its root manifest's [workspace] goes (a
// virtual root's manifest is set aside), and what its packages take from it (`version.workspace =
// true`, `serde.workspace = true`, `lints.workspace = true`) is written into each package's
// manifest, as `cargo package` does, so no two members' workspace settings meet. The clones are
// kept from run to run (members.mjs, PIPT-135), so every file is put back at the run's end, and a
// rewritten manifest keeps its time: cargo reruns a build script that names no rerun-if-changed
// whenever any file of its package is newer than its last run, a manifest included, so a manifest
// written new each run would rebuild its package every run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';

const slash = file => file.split(path.sep).join('/');
const dependencyTables = ['dependencies', 'dev-dependencies', 'build-dependencies'];
// Package fields that name a file, relative to the manifest that holds them.
const fileFields = new Set(['readme', 'license-file']);

// A workspace's shared settings, from its root manifest: {package, dependencies, lints}, each {}
// when absent. dir is the workspace root, against which their paths are read.
export function sharedSettings(manifest, dir) {
  const workspace = manifest.workspace || {};
  return {dir, package: workspace.package || {}, dependencies: workspace.dependencies || {}, lints: workspace.lints || {}};
}

// One dependency that says `workspace = true`, written out from the workspace's entry: its
// version, source and features with the package's own keys over them (features added, as Cargo
// adds them), a path made absolute.
function inheritDependency(name, local, shared, where) {
  if (!(name in shared.dependencies)) throw new Error(`${where}: ${name} takes its workspace's entry, which has none`);
  const base = typeof shared.dependencies[name] === 'string' ? {version: shared.dependencies[name]} : {...shared.dependencies[name]};
  const {workspace, features, ...own} = local;
  const merged = {...base, ...own};
  const allFeatures = [...new Set([...(base.features || []), ...(features || [])])];
  if (allFeatures.length) merged.features = allFeatures; else delete merged.features;
  if (typeof merged.path === 'string') merged.path = slash(path.resolve(shared.dir, merged.path));
  return merged;
}

// A package's manifest with everything it takes from its workspace written in, and no
// [workspace] of its own or `package.workspace` pointer. pkgDir is the manifest's folder.
export function inlineManifest(manifest, shared, pkgDir, where = pkgDir) {
  const out = structuredClone(manifest);
  delete out.workspace;
  if (out.package) {
    delete out.package.workspace;
    for (const [key, value] of Object.entries(out.package)) {
      if (value && typeof value === 'object' && value.workspace === true) {
        if (!(key in shared.package)) throw new Error(`${where}: package.${key} takes its workspace's, which has none`);
        const inherited = shared.package[key];
        out.package[key] = fileFields.has(key) && typeof inherited === 'string' ? slash(path.relative(pkgDir, path.resolve(shared.dir, inherited))) : inherited;
      }
    }
  }
  const tables = [out, ...Object.values(out.target || {})];
  for (const table of tables) for (const kind of dependencyTables) {
    for (const [name, value] of Object.entries(table[kind] || {})) {
      if (value && typeof value === 'object' && value.workspace === true) table[kind][name] = inheritDependency(value.package || name, value, shared, where);
    }
  }
  if (out.lints && out.lints.workspace === true) out.lints = shared.lints;
  return out;
}

// The world's feature pin (PIPT-134). Cargo unifies features over the packages a command names, so
// testing a batch's members alone gave every crate they share the feature set of that batch's
// members: batch 25 (ix/ix run 406) tested 37 members on Linux and 52 on Windows, a set no batch had
// built, and compiled 1,205 of 1,371 and 2,002 of 4,603 dependencies again (serde_core wanted `rc`
// and `default`, which no earlier set had asked for). Cargo's own answer, `resolver.
// feature-unification = "workspace"`, still needs -Zfeature-unification in 1.100. So the workspace
// gets a package, world-pin, that every test names beside the tested members: it depends on every
// package of every member (tested or not), with its default features, as naming it would, and on
// every package's dev-dependencies, which a test of it turns on. Cargo then resolves each shared
// crate's features as for the whole world, whatever subset a batch tests. world-pin's library is
// neither tested nor documented, so cargo builds nothing of it and nothing only it reaches: it only
// takes part in resolving features. A package with no library can't be depended on, so it gets a
// stand-in, world-pin-<n>, with its dependency and feature tables and an empty library.
export const pinName = 'world-pin';
const pinLib = {path: 'lib.rs', test: false, doctest: false};
// A dependency as a table, its path absolute (read against the folder of the manifest it was in)
// and its package named, so it can sit under another key in another manifest.
function movedDependency(key, spec, from) {
  const table = typeof spec === 'string' ? {version: spec} : {...spec};
  if (typeof table.path === 'string') table.path = slash(path.resolve(from, table.path));
  table.package ??= key;
  return table;
}
const movedTable = (table, from) => Object.fromEntries(Object.entries(table || {}).map(([key, spec]) => [key, movedDependency(key, spec, from)]));
// A package's tables of one kind, the top level's and each target's: [[target or null, table]].
const tablesOf = (manifest, kind) => [[null, manifest[kind]], ...Object.entries(manifest.target || {}).map(([cfg, table]) => [cfg, table[kind]])].filter(([, table]) => table && Object.keys(table).length);

// The pin's files, as [file relative to dir, text]: world-pin and each stand-in. packages are the
// workspace's, each {name, dir (its folder), manifest (as makeWorkspace wrote it), lib (whether it
// has a library another package can depend on)}.
export function pinFiles(packages) {
  const pin = {package: {name: pinName, version: '0.0.0', edition: '2021', publish: false}, lib: pinLib, dependencies: {}, target: {}};
  const files = [];
  const put = (cfg, key, spec) => {
    const at = cfg === null ? pin : (pin.target[cfg] ??= {});
    (at.dependencies ??= {})[key] = spec;
  };
  packages.forEach((pkg, i) => {
    if (pkg.lib) put(null, `m${i}`, {path: slash(pkg.dir), package: pkg.name});
    else {
      const name = `${pinName}-${i}`, folder = path.join(pinName, 'stand-ins', String(i));
      const stand = {package: {name, version: '0.0.0', edition: '2021', publish: false, build: false, autobins: false, autoexamples: false, autotests: false, autobenches: false}, lib: pinLib};
      if (pkg.manifest.features) stand.features = pkg.manifest.features;
      for (const kind of ['dependencies', 'build-dependencies']) for (const [cfg, table] of tablesOf(pkg.manifest, kind)) {
        const moved = movedTable(table, pkg.dir);
        if (cfg === null) stand[kind] = moved; else ((stand.target ??= {})[cfg] ??= {})[kind] = moved;
      }
      files.push([path.join(folder, 'Cargo.toml'), TOML.stringify(stand)], [path.join(folder, 'lib.rs'), '']);
      put(null, `m${i}`, {path: `stand-ins/${i}`, package: name}); // read against world-pin's folder
    }
    for (const [cfg, table] of tablesOf(pkg.manifest, 'dev-dependencies')) for (const [key, spec] of Object.entries(table)) put(cfg, `d${i}-${key}`, movedDependency(key, spec, pkg.dir));
  });
  if (!Object.keys(pin.target).length) delete pin.target;
  return [[path.join(pinName, 'Cargo.toml'), TOML.stringify(pin)], [path.join(pinName, 'lib.rs'), ''], ...files];
}

// The times makeWorkspace's restore puts back, kept in a file beside the workspace as it goes: a run
// cancelled before its end (a batch's other platform failing stops it, stop-run.mjs) never restores,
// and the next run's checkout then writes each changed manifest new. That run reads the file before
// its clones move (members.mjs keepClones) and gives each manifest whose content is again what it
// was its time back (restoreTimes). Each entry is {file, mtime (ms), hash (sha256 of its bytes)}.
export const timesFile = dir => path.join(dir, '.member-workspace-times.json');
export const contentHash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
export function readTimes(dir) {
  try { const entries = JSON.parse(fs.readFileSync(timesFile(dir), 'utf8')); return Array.isArray(entries) ? entries : []; }
  catch { return []; }
}
// Each file whose bytes are again those recorded gets its recorded time; returns how many did.
export function restoreTimes(entries) {
  let restored = 0;
  for (const {file, mtime, hash} of entries) {
    try {
      if (contentHash(fs.readFileSync(file)) !== hash || fs.statSync(file).mtimeMs === mtime) continue;
      fs.utimesSync(file, mtime / 1000, mtime / 1000);
      restored++;
    } catch { /* gone, or changed: the checkout's time stands */ }
  }
  return restored;
}

// The generated workspace's manifest: its members as paths from its folder.
export function workspaceManifest(dir, packageDirs) {
  const members = [...new Set(packageDirs.map(pkg => slash(path.relative(dir, pkg))))].sort();
  return `# A world batch's members, tested as one workspace (pipeline-templates rust/world-workspace.mjs).\n[workspace]\nresolver = "2"\nmembers = [\n${members.map(member => `  ${JSON.stringify(member)},\n`).join('')}]\n`;
}

// Makes the member clones one workspace at dir: each repository's workspace ({repo, root, packages:
// [manifest paths]}, read from cargo metadata before anything changes) loses its own [workspace],
// its packages' manifests take what they inherited, and dir gets the manifest, the world's lock and
// the root's Cargo config. A package is its manifest's path, or {manifest, lib} where lib says
// whether it has a library (by default it has). With pin, the workspace also gets world-pin
// (pinFiles) over all of them but a repository's marked unpinned (a changed member the platform
// doesn't place, which only its users there take in). Returns restore(), which puts every manifest back and removes dir's
// files, each manifest with the time it had. A manifest rewritten takes the newer of its own time and
// its workspace root's (whose shared settings it took in), so it is as new as what it was made from.
export function makeWorkspace(dir, repositories, {lock, config = null, pin = false}) {
  const saved = new Map();
  const keep = file => {
    if (saved.has(file)) return;
    const stat = fs.statSync(file, {throwIfNoEntry: false});
    saved.set(file, stat ? {text: fs.readFileSync(file), atime: stat.atime, mtime: stat.mtime} : null);
    if (!stat) return;
    // Recorded before the file changes, for a run that never reaches restore (timesFile).
    const times = [...saved].filter(([, was]) => was).map(([name, was]) => ({file: name, mtime: was.mtime.getTime(), hash: contentHash(was.text)}));
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(timesFile(dir), JSON.stringify(times));
  };
  const timeOf = file => saved.get(file)?.mtime ?? fs.statSync(file).mtime;
  const restore = () => {
    for (const [file, was] of saved) {
      if (was === null) { fs.rmSync(file, {force: true}); continue; }
      fs.writeFileSync(file, was.text);
      fs.utimesSync(file, was.atime, was.mtime);
    }
    for (const [file] of saved) fs.rmSync(`${file}.member-workspace`, {force: true});
    fs.rmSync(timesFile(dir), {force: true});
  };
  try {
    const packageDirs = [], pinned = [];
    for (const {repo, root, packages, unpinned = false} of repositories) {
      const rootFile = path.join(root, 'Cargo.toml'), rootManifest = TOML.parse(fs.readFileSync(rootFile, 'utf8'));
      const shared = sharedSettings(rootManifest, root);
      for (const entry of packages) {
        const file = typeof entry === 'string' ? entry : entry.manifest;
        const manifest = path.resolve(file) === path.resolve(rootFile) ? rootManifest : TOML.parse(fs.readFileSync(file, 'utf8'));
        keep(file);
        const inlined = inlineManifest(manifest, shared, path.dirname(file), `${repo} ${slash(path.relative(root, file))}`);
        const time = new Date(Math.max(timeOf(file), timeOf(rootFile)));
        fs.writeFileSync(file, TOML.stringify(inlined));
        fs.utimesSync(file, time, time);
        packageDirs.push(path.dirname(file));
        if (inlined.package?.name && !unpinned) pinned.push({name: inlined.package.name, dir: path.dirname(file), manifest: inlined, lib: typeof entry === 'string' || entry.lib !== false});
      }
      // A virtual root (no package of its own) is set aside: a manifest with neither is an error.
      if (!rootManifest.package && rootManifest.workspace) {
        keep(rootFile);
        fs.renameSync(rootFile, `${rootFile}.member-workspace`);
      }
    }
    const pins = pin ? pinFiles(pinned) : [];
    for (const [file] of pins) if (path.basename(file) === 'Cargo.toml') packageDirs.push(path.join(dir, path.dirname(file)));
    for (const [file, text] of [['Cargo.toml', workspaceManifest(dir, packageDirs)], ['Cargo.lock', lock], ...(config ? [[path.join('.cargo', 'config.toml'), config]] : []), ...pins]) {
      const full = path.join(dir, file);
      keep(full);
      fs.mkdirSync(path.dirname(full), {recursive: true});
      fs.writeFileSync(full, text);
    }
    return restore;
  } catch (error) { restore(); throw error; }
}
