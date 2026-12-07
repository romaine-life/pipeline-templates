// The world's lock links (PIPT-130, ORD-45; kb world-lock-lowered-link-refused): a
// world batch refuses a Cargo.lock in which a package and one of its dependencies are linked to
// two versions of a third crate when one side's own requirement accepts the other side's higher
// version, read from the lock in the batch's plan, before anything compiles.
//
// Why: the world's lock holds many crates in more than one version (windows in six), legitimately:
// a package needing windows 0.58 and another needing 0.62 each get theirs, as a fresh resolution
// would give them, and every crate author built that combination. What no author built is a split
// cargo makes by reuse: a crate entering the lock is linked to a version already there, not the
// newest its requirement accepts (cargo's register_previous_locks). Batch 16 linked gpu-allocator
// 0.28 (windows >=0.53, <=0.62) to windows 0.54, which cpal and sysinfo had, beside wgpu-hal 30.0.2
// on windows 0.62.2; wgpu-hal hands gpu-allocator DirectX objects, so the two windows versions met
// in one call and the build failed with E0277 (`&ID3D12Heap: Param`), found only by compiling. A
// package and its direct dependency are where types cross: the dependency's API takes and returns
// its crates' types, and the package calls it with its own. A split whose two sides couldn't share
// a version is what each side's author built and tested; one where they could is the lock's own
// doing, and the fix is to link the lower side to the other version (as ix/ix 16d6ba51 did).
//
// The lock's registry packages' requirements are read from the crates.io sparse index (the same
// files cargo reads), a git package's from its Cargo.toml at its locked commit on Forgejo.
//
// A batch is judged on what it changes: a split its root's main already holds (the base lock, the
// batch commit's parent's) is reported, not refused. A check that failed every batch on what main
// already held would stop the world for something no batch did (ix/ix 04de861 took first-compile's
// lock, which keeps 25 such links so the world's build stays warm; world batch 1 failed on them).
// Fixing those is a change of main's lock of its own.
import TOML from '@iarna/toml';
import semver from 'semver';
import {lockPackages} from './world.mjs';
import {request} from '../lib.mjs';
import {server} from '../world.mjs';

const registry = source => typeof source === 'string' && source.startsWith('registry+');

// Every split in a lock (lockPackages' packages): a package (P) depending on crate C at one
// version and on a package (D) depending on C at another, C from the registry. Each
// {package, dependency, crate, packageVersion, dependencyVersion} with the two packages as the lock
// has them.
export function splits(packages) {
  const found = [];
  for (const p of packages) {
    const direct = new Map();
    for (const i of p.deps) if (registry(packages[i].source)) {
      const c = packages[i];
      if (!direct.has(c.name)) direct.set(c.name, []);
      direct.get(c.name).push(c.version);
    }
    for (const i of p.deps) {
      const d = packages[i], has = new Set(d.deps.map(j => `${packages[j].name} ${packages[j].version}`));
      for (const j of d.deps) {
        const c = packages[j];
        if (!registry(c.source) || !direct.has(c.name) || direct.get(c.name).includes(c.version)) continue;
        // A dependency taking the package's version too (serde_with on jiff 0.2 and 1, by feature)
        // has an API for it: no split there.
        for (const version of direct.get(c.name)) if (!has.has(`${c.name} ${version}`)) found.push({package: p, dependency: d, crate: c.name, packageVersion: version, dependencyVersion: c.version});
      }
    }
  }
  return found;
}

// A Cargo requirement (`0.53`, `>=0.53, <=0.62`, `~1.2`, `=1.2.3`, `*`) as a semver range: Cargo's
// comparators are comma-separated, and a bare version is a caret requirement.
export function cargoRange(req) {
  const parts = String(req).split(',').map(part => part.trim()).filter(Boolean)
    .map(part => /^\d/.test(part) ? `^${part}` : part.replace(/^(>=|<=|>|<|=|~|\^)\s+/, '$1'));
  return parts.length ? parts.join(' ') : '*';
}
// Whether a Cargo requirement accepts a version; a pre-release only where the requirement names one,
// as Cargo has it.
export const accepts = (req, version) => semver.satisfies(version, cargoRange(req));

// The crates.io sparse index's file for a crate name (cargo's layout: 1/, 2/, 3/<first>/, then
// <first two>/<next two>/), every version's entry.
export const indexPath = name => {
  const lower = name.toLowerCase();
  if (lower.length <= 2) return `${lower.length}/${lower}`;
  if (lower.length === 3) return `3/${lower[0]}/${lower}`;
  return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
};
export const crateIndex = (fetchText = defaultFetch) => {
  const cache = new Map();
  return name => {
    if (!cache.has(name)) cache.set(name, fetchText(`https://index.crates.io/${indexPath(name)}`).then(text =>
      (text || '').split('\n').filter(Boolean).map(line => JSON.parse(line))));
    return cache.get(name);
  };
};
async function defaultFetch(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {signal: AbortSignal.timeout(30000)});
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

// A registry package's requirements on a crate: its index entry's normal and build dependencies
// on it (by their real name, past a rename).
export async function registryRequirements(index, pkg, crate) {
  const entry = (await index(pkg.name)).find(version => version.vers === pkg.version);
  if (!entry) return null;
  return entry.deps.filter(dep => (dep.package || dep.name) === crate && dep.kind !== 'dev').map(dep => dep.req);
}

// A manifest's dependency tables, normal and build, its targets' included.
function dependencyTables(manifest) {
  const tables = [manifest.dependencies, manifest['build-dependencies'], manifest['build_dependencies']];
  for (const target of Object.values(manifest.target || {})) tables.push(target.dependencies, target['build-dependencies'], target['build_dependencies']);
  return tables.filter(Boolean);
}

// A git package's requirements on a crate, from the Cargo.toml in its repository's files at its
// commit (files: [{path, text}], every Cargo.toml there) whose package is it, a `workspace = true`
// entry read from the nearest workspace above it. null when no manifest names the package.
export function manifestRequirements(files, pkg, crate) {
  const parsed = files.map(file => { try { return {path: file.path, manifest: TOML.parse(file.text)}; } catch { return null; } }).filter(Boolean);
  const own = parsed.find(file => file.manifest.package?.name === pkg.name);
  if (!own) return null;
  const folder = file => file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
  const workspace = parsed.filter(file => file.manifest.workspace && (folder(file) === '' || `${folder(own)}/`.startsWith(`${folder(file)}/`)))
    .sort((a, b) => folder(b).length - folder(a).length)[0]?.manifest.workspace.dependencies || {};
  const reqs = [];
  for (const table of dependencyTables(own.manifest)) for (const [key, value] of Object.entries(table)) {
    let entry = typeof value === 'string' ? {version: value} : value;
    if (entry.workspace === true) { const shared = workspace[key]; entry = {...(typeof shared === 'string' ? {version: shared} : shared || {}), ...entry}; }
    if ((entry.package || key) === crate && typeof entry.version === 'string') reqs.push(entry.version);
  }
  return reqs;
}

// Every Cargo.toml in a repository at a commit, read from Forgejo with a read token.
export const forgejoManifests = (token, base = server()) => {
  const cache = new Map();
  return (repo, commit) => {
    const key = `${repo}#${commit}`;
    if (!cache.has(key)) cache.set(key, (async () => {
      const tree = [];
      for (let page = 1; ; page++) {
        const result = await request(`${base}/api/v1/repos/${repo}/git/trees/${commit}?recursive=true&per_page=1000&page=${page}`, {token});
        tree.push(...(result?.tree || []));
        if (!result?.truncated || (result?.tree || []).length === 0) break;
      }
      const paths = tree.filter(entry => entry.type === 'blob' && /(^|\/)Cargo\.toml$/.test(entry.path)).map(entry => entry.path);
      return Promise.all(paths.map(async file => ({path: file, text: await request(`${base}/api/v1/repos/${repo}/raw/${file.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`, {token, text: true})})));
    })());
    return cache.get(key);
  };
};

// A package's requirements on a crate: {reqs} (a list of Cargo requirements, possibly empty), or
// {why} when they can't be read. A package with no source is the root's own, read from the
// checkout (local: its Cargo.toml files). A failed read (crates.io or Forgejo unreachable) is
// unread, not a failure of the batch: it is no defect of the lock's.
async function requirements(pkg, crate, {index, manifests, local}) {
  try {
    const reqs = registry(pkg.source) ? await registryRequirements(index, pkg, crate)
      : pkg.repo && pkg.commit ? manifestRequirements(await manifests(pkg.repo, pkg.commit), pkg, crate)
      : !pkg.source ? manifestRequirements(local, pkg, crate) : null;
    return reqs === null ? {why: `${pkg.name} ${pkg.version}: no manifest names it`} : {reqs};
  } catch (error) {
    return {why: `${pkg.name} ${pkg.version}: ${error.message}`};
  }
}

// A side's requirements that hold it lower than they need to: each one accepting its linked
// version (so possibly the one that linked it) that also accepts the other side's, higher, version.
// A requirement accepting the other version only below its own (errno's windows-sys >=0.52, <0.62
// on 0.61.2, beside rustix's capped at 0.59) is what a fresh resolution gives: each requirement on
// its highest version.
const loweredBy = (reqs, linked, other) => semver.gt(other, linked) ? (reqs || []).filter(req => accepts(req, linked) && accepts(req, other)) : [];

// A split as main's lock and the batch's are compared: the package by name, the dependency by name
// and version, and the two versions of the crate they link. The package's own version is left out:
// a batch that bumps a package (a world member's next tag) carries its links forward unchanged, so
// a split main holds is the same split at the package's new version, not one the batch makes (world
// batch 17, ix/ix run 361: tuimail 0.2.13 -> 0.2.16 beside arboard 3.7.0 on windows-sys 0.52.0, which
// main held, refused; ORD-104). The dependency's version stays in: a dependency at a new version is
// a new entry in the lock, linked afresh, which is how batch 16's gpu-allocator came to be lowered.
const key = split => `${split.package.name} -> ${split.dependency.name} ${split.dependency.version}: ${split.crate} ${split.packageVersion} / ${split.dependencyVersion}`;

// The lock's splits held apart by a lowered link: each split with the requirements that would
// close it (lowered). With baseLock (the lock the batch's root holds on main), a split it already
// holds is counted in held and not judged: only a split the batch makes is. Without one, the whole
// lock is judged. unread lists the splits whose requirements couldn't be read.
export async function checkLinks(lock, {index = crateIndex(), manifests, local = [], host = server(), baseLock = null} = {}) {
  const onMain = new Set(baseLock === null ? [] : splits(lockPackages(baseLock, host)).map(key));
  const all = splits(lockPackages(lock, host)), judged = all.filter(split => !onMain.has(key(split)));
  const lowered = [], unread = [];
  await Promise.all(judged.map(async split => {
    const sides = await Promise.all([requirements(split.package, split.crate, {index, manifests, local}), requirements(split.dependency, split.crate, {index, manifests, local})]);
    const packageAccepts = loweredBy(sides[0].reqs, split.packageVersion, split.dependencyVersion);
    const dependencyAccepts = loweredBy(sides[1].reqs, split.dependencyVersion, split.packageVersion);
    if (dependencyAccepts.length || packageAccepts.length) lowered.push({...split, dependencyAccepts, packageAccepts});
    else if (sides.some(side => side.why)) unread.push({...split, why: sides.filter(side => side.why).map(side => side.why)});
  }));
  const order = (a, b) => key(a).localeCompare(key(b));
  return {splits: all.length, held: all.length - judged.length, lowered: lowered.sort(order), unread: unread.sort(order)};
}

// The refusal's lines: per split, the crate, the packages on each side and the fix.
export function describeLowered(split) {
  const {package: p, dependency: d, crate} = split;
  const fix = split.dependencyAccepts.length
    ? `${d.name} ${d.version} accepts ${crate} ${split.packageVersion} (${split.dependencyAccepts.join('; ')}): link it to ${split.packageVersion}`
    : `${p.name} ${p.version} accepts ${crate} ${split.dependencyVersion} (${split.packageAccepts.join('; ')}): link it to ${split.dependencyVersion}`;
  return `${crate}: ${p.name} ${p.version} uses ${split.packageVersion}, its dependency ${d.name} ${d.version} uses ${split.dependencyVersion}; ${fix}`;
}

// The plan's check: refuses (throws) when the batch's lock makes a lowered link main's lock
// (baseLock) doesn't hold. A split whose
// requirements couldn't be read is warned of, not refused: a requirement unread is no defect of the
// lock's.
export async function requireLinks(lock, {index, manifests, local, host, baseLock = null, log = console.log}) {
  const result = await checkLinks(lock, {index, manifests, local, host, baseLock});
  const onMain = baseLock === null ? ' (no base lock: the whole lock judged)' : `, ${result.held} already in main's lock and not judged`;
  log(`world lock links: ${result.splits} splits (a package and its dependency on two versions of a crate)${onMain}; ${result.lowered.length} the batch makes held apart by a link lower than its requirement allows`);
  for (const split of result.unread) log(`::warning title=World lock link unread::${key(split)}: requirement unread (${split.why.join('; ')})`);
  if (result.lowered.length) {
    for (const split of result.lowered) log(`::error title=World lock split::${describeLowered(split)}`);
    throw new Error(`the world's Cargo.lock links ${result.lowered.length} package(s) and their dependencies to two versions of a crate that one version would serve; types passed between them won't match (E0277, batch 16's gpu-allocator on windows 0.54 beside wgpu-hal on 0.62). Link each as said above.`);
  }
  return result;
}

// The lock main holds under a batch: the Cargo.lock at the batch commit's first parent, read from
// Forgejo with a read token; null when that commit keeps none.
export const forgejoBaseLock = (token, base = server()) => (repo, sha) => forgejoBaseFile(token, base)(repo, sha, 'Cargo.lock');
// A file of the root as main holds it under the batch commit (its parent); null when it has none.
export const forgejoBaseFile = (token, base = server()) => async (repo, sha, file) => {
  const commit = await request(`${base}/api/v1/repos/${repo}/git/commits/${sha}?stat=false&verification=false&files=false`, {token});
  const parent = commit?.parents?.[0]?.sha;
  if (!parent) throw new Error(`${repo} ${sha}: Forgejo names no parent commit, so main's ${file} under the batch can't be read`);
  return request(`${base}/api/v1/repos/${repo}/raw/${file}?ref=${parent}`, {token, allow404: true, text: true});
};
