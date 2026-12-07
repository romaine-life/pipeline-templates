// The world batch's member tests (PIPT-108; kb world-member-prs-no-own-build).
//
// A world member's pull request runs no build or test of its own (PIPT-107): the world's batch,
// anvil's group test of the root (ordos) with every changed member's crates as its libraries, is
// its test. That build runs the root's own tests, and the root's workspace is the root alone, so a
// member's own tests would run nowhere. Here the same batch also runs, for every member it
// changes and every member whose crates depend on a changed one, the tests of every package of
// that member's workspace with the world's Cargo.lock, on the platforms its topics name, in the
// batch's one build folder. Since PIPT-119 the members are one generated workspace, built once.
// Since PIPT-134 every member placed on the platform is in it, tested or not, and every test names
// world-pin, so cargo resolves features as for the whole world whichever members a batch tests:
// batch 25 tested a set no batch had and compiled most of the world's crates again
// (world-workspace.mjs pinFiles).
//
// The world's Cargo.lock is the root's at the batch commit, which anvil moved to every changed
// member's batch commit: it is copied over the member's own lock, so every crate the world builds
// is taken at the world's version and commit, and cargo fetch adds only what the world doesn't
// build (the member's dev-dependencies, its crates the world doesn't take). Every changed member's
// crates are patched in from their batch clones, the member's own included, as the root's build
// has them, so one copy of each is built and the build folder's artifacts are shared with it.
//
// Which members: the plan (default/group.mjs) reads the root's lock, whose entries list each
// package's dependencies, and takes every member with a package reaching a changed member's; and
// every member whose own lock names a changed member, which covers its dev-dependencies; then each
// one's topics from Forgejo, which say where its rust suite tests it.
import fs from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';
import {config} from '../config.mjs';
import {testJobs} from '../inputs.mjs';
import {childEnvironment, request} from '../lib.mjs';
import {declaresWorld, server} from '../world.mjs';
import {cloneRepositories, libraries, kindOf, workspaceDir} from '../go/group.mjs';
import {checkout, defaultClones, gba, patchFile} from './patch.mjs';
import {rustEnvironment} from './environment.mjs';
import {testToolEnvironment} from './tools.mjs';
import {cargoRecorded} from './units.mjs';
import {makeWorkspace, pinName} from './world-workspace.mjs';
import {costAgainstChange, lockGraph} from './measure.mjs';
import {readsOf, reach} from './reads.mjs';
import {git} from './members.mjs';
import {spawnSync} from 'node:child_process';

// Whether a group is a world batch: anvil's build of a root that declares a world, with the root
// as its one member.
export function isWorldBatch(group, manifest) {
  return group.members.length === 1 && group.members[0].repo === group.repo && declaresWorld(manifest);
}

// A lock's packages, each {name, version, source, repo, commit, deps}: repo (owner/name,
// lowercased) and commit for a git package on this Forgejo, deps the indices of the packages it
// depends on as the lock records them (normal and build dependencies; Cargo records a package's
// dev-dependencies only for a workspace member).
export function lockPackages(text, base = server()) {
  let lock;
  try { lock = TOML.parse(text); } catch (error) { throw new Error(`the world's Cargo.lock isn't TOML: ${error.message}`); }
  const host = new URL(base).hostname.toLowerCase();
  const packages = (lock.package || []).map(pkg => {
    let repo = null, commit = null;
    if (typeof pkg.source === 'string' && pkg.source.startsWith('git+')) {
      try {
        const url = new URL(pkg.source.slice(4));
        if (url.hostname.toLowerCase() === host) {
          repo = decodeURIComponent(url.pathname).replace(/\/+$/, '').replace(/\.git$/, '').replace(/^\/+/, '').toLowerCase();
          commit = url.hash.slice(1) || null;
        }
      } catch { /* not a URL: no repository of ours */ }
    }
    return {name: pkg.name, version: pkg.version, source: pkg.source ?? null, repo, commit, entries: pkg.dependencies || []};
  });
  const byName = new Map();
  packages.forEach((pkg, i) => { if (!byName.has(pkg.name)) byName.set(pkg.name, []); byName.get(pkg.name).push(i); });
  // A dependency is written `name`, `name version` or `name version (source)`, as much as tells it
  // apart; its source is the package's without the commit (`git+<url>?tag=v1`, not `...#<commit>`).
  const unpinned = source => source?.replace(/#.*$/, '');
  for (const pkg of packages) {
    pkg.deps = pkg.entries.map(entry => {
      const match = String(entry).match(/^(\S+)(?: (\S+))?(?: \((.+)\))?$/);
      if (!match) return -1;
      const [, name, version, source] = match;
      return (byName.get(name) || []).find(i => (!version || packages[i].version === version) && (!source || unpinned(packages[i].source) === source)) ?? -1;
    }).filter(i => i >= 0);
    delete pkg.entries;
  }
  return packages;
}

// The members whose packages depend, at any depth, on a package of a changed member (changed:
// owner/name repositories), as the lock records it: each {repo, sha}, sorted, the changed ones and
// the root (no repository) aside.
export function dependents(packages, changed) {
  const want = new Set([...changed].map(repo => repo.toLowerCase())), up = new Map();
  packages.forEach((pkg, i) => { for (const dep of pkg.deps) { if (!up.has(dep)) up.set(dep, []); up.get(dep).push(i); } });
  const seen = new Set(), queue = packages.flatMap((pkg, i) => want.has(pkg.repo) ? [i] : []);
  while (queue.length) for (const i of up.get(queue.shift()) || []) if (!seen.has(i)) { seen.add(i); queue.push(i); }
  const found = new Map();
  for (const i of seen) {
    const {repo, commit} = packages[i];
    if (repo && !want.has(repo) && !found.has(repo)) found.set(repo, commit);
  }
  return [...found].sort(([a], [b]) => a.localeCompare(b)).map(([repo, sha]) => ({repo, sha}));
}

// Where a member is tested, from its topics, as its own pull request's rust suite tested it before
// PIPT-107 (rust/group.mjs planRust): Linux and Windows by its rust-test- topics, Linux alone
// without them, and Linux when it has test services; its test-tool- topics' tools on Linux.
export function placeMember(member, topics) {
  const cfg = config(member.repo, topics, {files: [], read: () => null});
  if (!cfg.suites?.includes('rust')) return {...member, linux: false, windows: false, services: {}, tools: [], skip: 'not in the rust suite (no ci-rust topic)'};
  const jobs = testJobs('rust', cfg, () => true);
  return {...member, linux: jobs.linux || jobs.services, windows: jobs.windows, services: jobs.services ? {...cfg.service} : {}, tools: cfg.rust?.testTools || []};
}

// The members whose own Cargo.lock, at the commit the world takes them at, names a changed
// member: a member's lock records its workspace's dev-dependencies, which the root's lock can't
// (it resolves a dependency's normal and build dependencies alone), so a member using a changed
// one only in its tests is found here. packages is the root's lock (lockPackages); lockOf
// (repository, commit) is that member's Cargo.lock text, or null when it keeps none.
export async function lockDependents(packages, changed, lockOf, base = server()) {
  const want = new Set([...changed].map(repo => repo.toLowerCase())), members = new Map();
  for (const {repo, commit} of packages) if (repo && commit && !want.has(repo) && !members.has(repo)) members.set(repo, commit);
  const list = [...members].map(([repo, sha]) => ({repo, sha}));
  const locks = await mapLimit(list, 8, member => lockOf(member.repo, member.sha));
  return list.filter((member, i) => locks[i] && lockPackages(locks[i], base).some(pkg => want.has(pkg.repo))).sort((a, b) => a.repo.localeCompare(b.repo));
}

// The world batch's members to test: each changed member at its batch commit, then each member
// depending on one, by the root's lock or its own (lockOf, lockDependents), at the commit the
// world's lock takes it at, each placed by its topics (topicsOf: repository -> its topic list).
// lock is the root's at the batch commit.
// Each member reading changed ones, changed or not, carries via, their names: the test job tests a
// changed member only when its compiled inputs changed (from its commit before the batch,
// previousCommits), and one reading it only when that change reaches a library (narrowWorld,
// ORD-127).
// testAll (a reason; WORLD_TEST_ALL, an Actions variable of the root's repository) tests every member
// placed on a platform, one batch's deliberate fill of the test copies after a change every unit
// takes (a profile's, PIPT-137): with ORD-127 a batch tests only what its change reaches, so no
// change alone fills them. narrowWorld narrows nothing then.
export async function planWorld(group, lock, topicsOf, base = server(), lockOf = async () => null, {testAll = null} = {}) {
  const changed = new Map();
  for (const library of libraries(group)) if (kindOf(library) === 'cargo' && library.repo !== group.repo && !changed.has(library.repo.toLowerCase())) changed.set(library.repo.toLowerCase(), {repo: library.repo, sha: library.sha, changed: true});
  const packages = lockPackages(lock, base), found = new Map(), locks = new Map();
  const lockOnce = (repo, commit) => { const key = `${repo}@${commit}`; if (!locks.has(key)) locks.set(key, lockOf(repo, commit)); return locks.get(key); };
  for (const repo of changed.keys()) {
    for (const member of [...dependents(packages, [repo]), ...await lockDependents(packages, [repo], lockOnce, base)]) {
      // A changed member reading another changed one is tested for that one's change too.
      const entry = changed.get(member.repo) ?? (found.has(member.repo) ? found.get(member.repo) : found.set(member.repo, {...member}).get(member.repo));
      entry.via ??= [];
      if (!entry.via.includes(repo)) entry.via.push(repo);
    }
  }
  const members = [...changed.values(), ...[...found.values()].sort((a, b) => a.repo.localeCompare(b.repo)).map(member => ({...member, changed: false}))];
  // Every other member of the world (a repository the lock takes a package of), placed the same
  // way: the batch doesn't test them, but its build resolves features as if it did (pinned,
  // world-workspace.mjs pinFiles, PIPT-134), so each platform's members' build is the same
  // whatever subset a batch tests.
  const named = new Set([...members.map(member => member.repo.toLowerCase()), group.repo.toLowerCase()]), others = new Map();
  for (const {repo, commit} of packages) if (repo && commit && !named.has(repo) && !others.has(repo)) others.set(repo, {repo, sha: commit});
  const rest = [...others.values()].sort((a, b) => a.repo.localeCompare(b.repo));
  const topics = await mapLimit([...members, ...rest], 8, member => topicsOf(member.repo));
  if (testAll) return {members: [...members, ...rest.map(member => ({...member, changed: false}))].map((member, i) => placeMember(member, topics[i])), pinned: [], testAll};
  const pinned = rest.map((member, i) => placeMember(member, topics[members.length + i])).filter(member => member.linux || member.windows)
    .map(({repo, sha, linux, windows}) => ({repo, sha, linux: Boolean(linux), windows: Boolean(windows)}));
  return {members: members.map((member, i) => placeMember(member, topics[i])), pinned};
}

async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, async () => {
    while (next < items.length) { const i = next++; results[i] = await work(items[i]); }
  }));
  return results;
}

// A repository's topics, read from Forgejo with a read token.
export const forgejoTopics = (token, base = server()) => async repo => {
  const result = await request(`${base}/api/v1/repos/${repo}/topics`, {token});
  if (!Array.isArray(result?.topics)) throw new Error(`${repo}: Forgejo returned no topic list`);
  return result.topics;
};

// A member's Cargo.lock at a commit, read from Forgejo with a read token; null when it keeps none.
export const forgejoLock = (token, base = server()) => (repo, commit) =>
  request(`${base}/api/v1/repos/${repo}/raw/Cargo.lock?ref=${commit}`, {token, allow404: true, text: true});

// Whether a world batch changes the root's own code (PIPT-137): an entry of the root's top level
// other than Cargo.lock and Cargo.toml differs between the batch commit and the head of its
// default branch. anvil's own root commit moves only the lock and writes the root's version into
// Cargo.toml, so a batch of component changes reads false; a batch carrying a root pull request
// reads true. The release build compiles the root from the batch commit either way; the test job
// builds the root again only when this is true (rust/group.mjs test). A state that can't be read
// reads true, since building is the safe side. treeOf(repo, ref): the top-level entries
// ({path, sha}); headOf(repo): the default branch's commit.
const rootFiles = new Set(['Cargo.lock', 'Cargo.toml']);
export async function rootChanged(repo, sha, {treeOf, headOf}) {
  try {
    const head = await headOf(repo);
    if (!head) throw new Error('Forgejo names no default branch head');
    if (head === sha) return false;
    const [batch, main] = await Promise.all([treeOf(repo, sha), treeOf(repo, head)]);
    const own = tree => new Map(tree.filter(entry => !rootFiles.has(entry.path)).map(entry => [entry.path, entry.sha]));
    const ours = own(batch), theirs = own(main);
    return ours.size !== theirs.size || [...ours].some(([file, id]) => theirs.get(file) !== id);
  } catch (error) {
    console.log(`${repo}: whether the batch changes the root's own code can't be read (${error.message}), so the root is built as changed`);
    return true;
  }
}

// Whether the batch changes the root's settings or the world's lock beyond what moves on every
// landing (ORD-127): manifest, its Cargo.toml without [package] version, which is metadata (the
// version lives in the tag); lock, any package other than by a member's commit (a crates.io
// version, a member's package version or dependencies, a package added or gone). Either is a change
// to what the release compiles. A file main's side can't read counts as changed.
const ourCommit = base => new RegExp(`(source = "git\\+https?://${new URL(base).hostname.replace(/\./g, '\\.')}/[^"#]*)#[0-9a-f]+"`, 'gi');
export function rootInputs({manifest, baseManifest, lock, baseLock}, base = server()) {
  const settings = text => { const table = TOML.parse(text); if (table.package) delete table.package.version; return JSON.stringify(table); };
  let manifestChanged = true;
  try { manifestChanged = baseManifest == null || settings(manifest) !== settings(baseManifest); } catch { /* one that doesn't parse changed */ }
  const list = text => text.replace(/\r\n/g, '\n').replace(ourCommit(base), '$1"');
  return {manifest: manifestChanged, lock: baseLock == null || list(lock) !== list(baseLock)};
}

// A repository's top-level tree entries at a commit or branch, read from Forgejo with a read token.
export const forgejoRootTree = (token, base = server()) => async (repo, ref) => {
  const result = await request(`${base}/api/v1/repos/${repo}/git/trees/${encodeURIComponent(ref)}?per_page=1000`, {token});
  if (!Array.isArray(result?.tree) || result.truncated) throw new Error(`${repo} ${ref}: Forgejo returned no whole top-level tree`);
  return result.tree;
};

// The commit at the head of a repository's default branch, read from Forgejo with a read token.
export const forgejoDefaultHead = (token, base = server()) => async repo => {
  const info = await request(`${base}/api/v1/repos/${repo}`, {token});
  if (!info?.default_branch) throw new Error(`${repo}: Forgejo names no default branch`);
  const branch = await request(`${base}/api/v1/repos/${repo}/branches/${encodeURIComponent(info.default_branch)}`, {token});
  return branch?.commit?.id;
};

// What the batch changed, for its cost report (rust/measure.mjs, ORD-126). The plan records each
// changed member's commit before the batch (from: the one the lock main holds under the batch
// commit names; null for a member new to the world). The world output reaches each job as one
// environment variable, which Windows caps at 32,767 characters, so the files go no further than
// the plan's log: each job reads them again for its report (touchedFiles).
export function previousCommits(world, baseLock, base = server()) {
  const before = new Map();
  for (const pkg of baseLock ? lockPackages(baseLock, base) : []) if (pkg.repo && pkg.commit && !before.has(pkg.repo)) before.set(pkg.repo, pkg.commit);
  for (const member of world.members.filter(member => member.changed)) member.from = before.get(member.repo.toLowerCase()) ?? null;
  return world;
}

// The files that differ between each changed member's from and its batch commit (files, the first
// `limit` sorted, with filesTotal), read as two whole trees so a file changed and changed back
// counts as untouched. A member whose trees can't be read is left without files, and the cost
// report says nothing of it. treeOf(repo, sha): Map(path -> blob id). Returns the changed members,
// each a copy with its files.
export async function touchedFiles(world, {treeOf, limit = 2000, log = console.log}) {
  return mapLimit(world.members.filter(member => member.changed), 4, async ({...member}) => {
    const from = member.from ?? null;
    try {
      let files;
      if (from === member.sha) files = [];
      else {
        const [old, now] = await Promise.all([from ? treeOf(member.repo, from) : new Map(), treeOf(member.repo, member.sha)]);
        files = [...new Set([...old.keys(), ...now.keys()])].filter(file => old.get(file) !== now.get(file)).sort();
      }
      member.filesTotal = files.length;
      member.files = files.slice(0, limit);
    } catch (error) { log(`${member.repo}: the files its commits touched can't be read (${error.message}), so the cost report leaves it out`); }
    return member;
  });
}

// The packages from outside our repositories whose version or source the batch's lock moved
// against main's: a batch that moves one compiles it, as it should.
export function lockMoved(baseLock, lock, base = server()) {
  const key = pkg => `${pkg.name} ${pkg.version} ${pkg.source}`;
  const had = new Set((baseLock ? lockPackages(baseLock, base) : []).filter(pkg => !pkg.repo).map(key));
  return [...new Set(lockPackages(lock, base).filter(pkg => !pkg.repo && pkg.source && !had.has(key(pkg))).map(pkg => pkg.name))].sort();
}

// A repository's whole tree at a commit, its files by path -> blob id, read from Forgejo a page at
// a time with a read token.
export const forgejoTreeFiles = (token, base = server()) => async (repo, sha) => {
  // Forgejo says truncated on every page of a tree longer than one, the last too: total_count
  // (every entry, folders included) says when it's whole.
  const files = new Map();
  let seen = 0;
  for (let page = 1; page < 100; page++) {
    const result = await request(`${base}/api/v1/repos/${repo}/git/trees/${encodeURIComponent(sha)}?recursive=true&per_page=1000&page=${page}`, {token});
    if (!Array.isArray(result?.tree)) throw new Error(`${repo} ${sha}: Forgejo returned no tree`);
    for (const entry of result.tree) if (entry.type === 'blob') files.set(entry.path, entry.sha);
    seen += result.tree.length;
    if (!result.truncated || !result.tree.length || seen >= (result.total_count ?? 0)) return files;
  }
  throw new Error(`${repo} ${sha}: its tree runs past 100 pages`);
};

// What a world batch job compiled against what the batch changed (rust/measure.mjs
// costAgainstChange): the plan's changed members with their touched files, the member clones the
// job built from (none for the release build, which reads our crates from cargo's git checkouts),
// and a dependency graph from the world's lock and every clone's own, which holds the members'
// dev-dependencies.
export async function worldCost(group, world, units, clones = defaultClones(), {root = '.', base = server(), treeOf = forgejoTreeFiles(process.env.TOKEN || process.env.PRIVATE_GIT_TOKEN, base)} = {}) {
  const changed = await touchedFiles(world, {treeOf});
  const dirs = [...world.members, ...(world.pinned || [])].map(member => [member.repo, checkout(group, member.repo, root, clones)]).filter(([, dir]) => fs.existsSync(dir));
  const kept = worldLockFile(root), lock = fs.readFileSync(fs.existsSync(kept) ? kept : path.join(root, 'Cargo.lock'), 'utf8');
  const lists = [lockPackages(lock, base)];
  for (const [, dir] of dirs) {
    const own = path.join(dir, 'Cargo.lock');
    try { if (fs.existsSync(own)) lists.push(lockPackages(fs.readFileSync(own, 'utf8'), base)); } catch { /* a lock cargo can't read names nothing */ }
  }
  return costAgainstChange(units, {changed, clones: dirs, graph: lockGraph(lists), moved: world.moved || []});
}

// The plan's world output, as the jobs read it back: '' (no world batch) is none.
export function parseWorld(text) {
  if (!text) return null;
  const world = JSON.parse(text);
  if (!Array.isArray(world?.members)) throw new Error('WORLD must be the plan\'s world output: {"members":[...]}');
  return {...world, pinned: Array.isArray(world.pinned) ? world.pinned : []};
}

export function describeWorld(world) {
  const changed = world.members.filter(member => member.changed).length;
  console.log(`world batch: ${changed} changed members and ${world.members.length - changed} depending on them, each tested with the world's Cargo.lock`);
  if (world.testAll) console.log(`  every member is tested, as a deliberate fill of the test copies: WORLD_TEST_ALL (${world.testAll}); unset it once this batch has run`);
  if (world.root === false) console.log('  the root: only its Cargo.lock and Cargo.toml change, so its tests aren\'t built; the release build compiles it');
  else if (world.root === true) console.log('  the root: its own code changes, so it is linted and tested too');
  for (const member of world.members) {
    const where = member.skip || [member.linux && `linux${Object.keys(member.services).length ? ` with ${Object.keys(member.services).join(', ')}` : ''}`, member.windows && 'windows'].filter(Boolean).join(' and ');
    console.log(`  ${member.repo} at ${member.sha.slice(0, 12)}${member.changed ? ' (changed)' : ''}: ${where}`);
    if (member.changed && member.from !== undefined) console.log(`    ${member.from ? `since ${member.from.slice(0, 12)}` : 'new to the world'}`);
  }
  if (world.moved?.length) console.log(`  the lock moves ${world.moved.length} outside crates: ${world.moved.join(', ')}`);
}

// The plan's outputs a world batch adds to: a platform's Rust job runs when a member is tested
// there, and Linux services start when a member's tests need them.
export function worldOutputs(outputs, world) {
  if (!world) return outputs;
  const tested = platform => world.members.some(member => member[platform]);
  return {...outputs, 'rust-linux': outputs['rust-linux'] || tested('linux'), 'rust-windows': outputs['rust-windows'] || tested('windows'),
    'rust-services': outputs['rust-services'] || worldServices(world).length > 0};
}
const worldServices = world => Object.entries(Object.assign({}, ...world.members.filter(member => member.linux).map(member => member.services)));
export const servicesOf = world => Object.fromEntries(world ? worldServices(world) : []);

// The world's lock, kept by prepare before anything rewrites the root's (the root's own cargo fetch
// re-resolves its patched entries in place).
export const worldLockFile = (root = '.') => path.resolve(root, workspaceDir, 'world-Cargo.lock');
const patchOf = (member, root) => path.resolve(root, workspaceDir, `world-patch-${member.repo.split('/').join('.')}.toml`);

// Clone the members tested on platform that the batch didn't change (the changed ones are the
// group's libraries, cloned by rust/group.mjs prepare at their batch commits), and keep the lock.
// fetch is how: a fresh clone (the prepare step), or the copy's kept clones moved to these commits
// (the test step, members.mjs keepClones).
export async function prepareWorld(group, world, platform, {root = '.', clones = defaultClones(), url, env, fetch = cloneRepositories} = {}) {
  fs.mkdirSync(path.join(root, workspaceDir), {recursive: true});
  fs.copyFileSync(path.join(root, 'Cargo.lock'), worldLockFile(root));
  const repos = world.members.filter(member => member[platform] && !member.changed).map(({repo, sha}) => ({repo, sha}));
  const pinned = (world.pinned || []).filter(member => member[platform]).map(({repo, sha}) => ({repo, sha}));
  if (repos.length) await fetch(repos, {root: clones, url, env});
  // A member the batch doesn't test that can't be fetched only leaves the pin (testWorld takes the
  // clones that hold a Cargo.toml), said here.
  if (pinned.length) await fetch(pinned, {root: clones, url, env, limit: 8}).catch(error => console.log(`::warning title=World pin incomplete::${error.message}`));
  console.log(`${platform}: ${world.members.filter(member => member[platform]).length} world members to test (${repos.length} cloned at the world's commits), and ${pinned.length} more whose features the build takes in`);
}

const seconds = started => `${Math.round((Date.now() - started) / 1000)}s`;
function cargo(args, {cwd, env, stderr}) {
  console.log(`$ cargo ${args.join(' ')}`);
  return cargoRecorded(args, {cwd, env, stderr});
}

// The workspace of a repository's clone, as cargo reads it before anything changes: its root
// folder and its packages, each {name, manifest, lib}: lib, whether it has a library another
// package can depend on (the world's feature pin depends on it, or on a stand-in when it hasn't).
const libKinds = new Set(['lib', 'rlib', 'dylib', 'proc-macro']);
export function cloneWorkspace(dir) {
  const result = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {cwd: dir, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit']});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo metadata failed in ${dir}`);
  const metadata = JSON.parse(result.stdout), members = new Set(metadata.workspace_members);
  return {root: metadata.workspace_root, packages: metadata.packages.filter(pkg => members.has(pkg.id))
    .map(pkg => ({name: pkg.name, version: pkg.version, manifest: pkg.manifest_path, lib: (pkg.targets || []).some(target => target.kind.some(kind => libKinds.has(kind)))}))};
}

// The root's own Cargo config, as committed (its build adds the group's patch to the file), so the
// members build with the flags the root does and share its build folder's crates.
function rootConfig(root) {
  const result = spawnSync('git', ['-C', root, 'show', 'HEAD:.cargo/config.toml'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
  return result.status === 0 ? result.stdout : null;
}

// Each world member's own tests on platform, after the root's, with the world's lock in place of
// its own and the changed members patched in, in the root's build folder (the job's kept copy,
// rust/group.mjs). The members are one workspace (world-workspace.mjs, PIPT-119), built once, then
// each member's packages tested on that build; where that workspace can't be made or fetched,
// each member's own workspace is tested as before. Returns {repo: {result, failed, seconds}}.
export async function testWorld(group, world, platform, {root = '.', clones = defaultClones(), run = cargo, workspaceOf = cloneWorkspace, base = server(), narrow = null} = {}) {
  if (narrow) world = await narrowWorld(world, platform, {...narrow, dirOf: repo => checkout(group, repo, root, clones)});
  const tested = world.members.filter(member => member[platform]);
  if (!tested.length) return {};
  const lock = fs.readFileSync(worldLockFile(root), 'utf8'), started = Date.now();
  rustEnvironment(process.env.PRIVATE_GIT_TOKEN, lock);
  const shared = childEnvironment();
  const envOf = member => ({...shared, ...(platform === 'linux' ? testToolEnvironment(member.tools) : {})});
  const outcome = {}, buildable = [];
  for (const member of tested) {
    const dir = checkout(group, member.repo, root, clones);
    if (!fs.existsSync(path.join(dir, 'Cargo.toml'))) outcome[member.repo] = {result: 'fail', failed: ['no Cargo.toml at its root, where its rust suite tests'], seconds: 0};
    else if (gba(dir)) { console.log(`${member.repo}: a GBA crate, built for the console alone; no host tests`); outcome[member.repo] = {result: 'pass', failed: [], seconds: 0}; }
    else buildable.push(member);
  }
  // The members the batch doesn't test, whose packages the build resolves features with (pinned).
  const pinned = (world.pinned || []).filter(member => member[platform]).map(member => ({...member, dir: checkout(group, member.repo, root, clones)}))
    .filter(member => fs.existsSync(path.join(member.dir, 'Cargo.toml')) && !gba(member.dir));
  // The changed members this platform doesn't place (testTogether's offPlatform).
  const off = new Set(world.members.filter(member => member.changed && !member[platform]).map(member => member.repo.toLowerCase()));
  let together = {};
  if (buildable.length) {
    together = await testTogether(group, buildable, {root, clones, run, workspaceOf, base, lock, envOf, pinned, off, platform});
    // A pin that can't be made or fetched (a member the batch doesn't test whose manifest cargo
    // refuses) leaves the tested members' own feature set, as before PIPT-134, which the cold check
    // then judges like any other build.
    if (!together && pinned.length) {
      console.log(`::warning title=World build not pinned::the members' workspace couldn't be made with the ${pinned.length} members the batch doesn't test; their features are left out, so shared crates may build in a set the copy hasn't`);
      together = await testTogether(group, buildable, {root, clones, run, workspaceOf, base, lock, envOf, pinned: [], off, platform});
    }
  }
  Object.assign(outcome, together || await testEach(group, buildable, {root, clones, run, lock, envOf}));
  const ordered = Object.fromEntries(tested.map(member => [member.repo, outcome[member.repo]]));
  console.log(`== ${platform}: world members' tests (${tested.length}, ${seconds(started)} in all)`);
  for (const [repo, {result, failed, seconds: took}] of Object.entries(ordered)) console.log(`${result.padEnd(4)}  ${repo} (${took}s)${failed.length ? `: ${failed.join(', ')}` : ''}`);
  return ordered;
}

// The files a changed member's batch commit changes from from, its commit main's lock takes
// (previousCommits), read in its kept clone (rust/members.mjs, which moved it to sha): from is
// fetched alone when the clone lacks it. Renames are a removal and an addition, so both paths
// count. null when they can't be read, which reaches as far as a change can (reads.mjs reach).
export async function changedFiles(dir, {repo, sha, from}, {url, env = process.env, run = git} = {}) {
  try {
    const at = ['-C', dir];
    await run([...at, 'cat-file', '-e', `${from}^{commit}`], {env}).catch(() => run([...at, 'fetch', '-q', '--depth', '1', '--no-tags', url(repo), from], {env}));
    const out = await run([...at, 'diff', '--name-only', '--no-renames', '-z', from, sha], {env});
    return out.split('\0').filter(Boolean);
  } catch (error) {
    console.log(`${repo}: its changed files from ${from.slice(0, 12)} couldn't be read (${error.message})`);
    return null;
  }
}

// The world's members on platform narrowed to what the batch's compiled inputs reach (ORD-127): a
// changed member is tested only when its build reads a file the batch changes (reads.mjs reach, by
// Cargo's dep-info in profiles, the copy's build folders), and a member reading changed ones (via)
// only when one's change reaches a library others link. A member left untested stays in the build
// as a pinned one, so the build resolves the same features (PIPT-134). A plan from before ORD-127
// (no from) narrows nothing. changesOf(member) is its changed files; dirOf(repo) its clone.
export async function narrowWorld(world, platform, {profiles, url, env, dirOf, changesOf = member => changedFiles(dirOf(member.repo), member, {url, env}), read = readsOf, log = console.log}) {
  const changed = world.members.filter(member => member.changed);
  if (world.testAll) { log(`${platform}: every member placed here is tested: WORLD_TEST_ALL (${world.testAll})`); return world; }
  if (!changed.length || changed.some(member => member.from === undefined)) return world;
  const reads = read(profiles, changed.map(member => member.repo.toLowerCase()), {log}), levels = new Map();
  for (const member of changed) {
    const files = member.from ? await changesOf(member) : null;
    const {level, why} = member.from ? reach(reads.get(member.repo.toLowerCase()), files) : {level: 'lib', why: 'it is new to the world'};
    levels.set(member.repo.toLowerCase(), level);
    log(`  ${member.repo} ${member.from ? `${member.from.slice(0, 12)}..` : ''}${member.sha.slice(0, 12)}:${level === 'lib' ? 'reaches it and its readers' : level === 'own' ? 'reaches its own tests alone' : 'reaches nothing compiled'} (${why})`);
  }
  const reaching = member => (member.via ?? []).filter(repo => levels.get(repo) === 'lib');
  const keep = member => member.changed ? levels.get(member.repo.toLowerCase()) !== null || reaching(member).length > 0
    : !member.via || reaching(member).length > 0;
  // A member left untested stays listed with the platform off (a changed one is still patched in,
  // and testTogether's off-platform rule is for members the platform doesn't place at all).
  const placed = world.members.filter(member => member[platform] && !keep(member));
  log(`${platform}: ${world.members.filter(member => member[platform] && keep(member)).length} world members to test by what the batch's compiled inputs reach; ${placed.length} left untested${placed.length ? `: ${placed.map(member => member.repo).join(', ')}` : ''}`);
  return {...world, members: world.members.map(member => placed.includes(member) ? {...member, [platform]: false, untested: true} : member),
    pinned: [...(world.pinned || []), ...placed.map(({repo, sha, linux, windows}) => ({repo, sha, linux: Boolean(linux), windows: Boolean(windows)}))]};
}

// The members' build gives build scripts, proc-macros and what only they use the debuginfo every
// other crate has. Cargo builds those without debuginfo, but a crate that a tested member also
// takes as a normal dependency is built once, with it; so which tested members a batch has
// decided whether glob or semver was built with debuginfo or without, a unit of its own each way,
// and each crate built on them followed (run 436, testing 4 members after run 426's 78, compiled
// 13 crates.io crates on Windows and 9 on Linux, PIPT-136). With these, the unit is the same
// whichever members are tested.
export const hostDebuginfo = {CARGO_PROFILE_DEV_BUILD_OVERRIDE_DEBUG: 'true', CARGO_PROFILE_TEST_BUILD_OVERRIDE_DEBUG: 'true'};

// Whether a member placed on the platform uses a repository: placed (repository -> its clone) are
// the platform's members; one uses it when a package of its depends on one of the repository's by
// the world's lock (lock), or its own Cargo.lock names it, which covers its dev-dependencies.
export function usedBy(lock, placed, base = server()) {
  const packages = lockPackages(lock, base), members = new Map([...placed].map(([repo, cloned]) => [repo.toLowerCase(), cloned]));
  const owns = new Map();
  const ownLock = cloned => {
    if (!owns.has(cloned)) {
      const file = path.join(cloned, 'Cargo.lock');
      let found = [];
      try { if (fs.existsSync(file)) found = lockPackages(fs.readFileSync(file, 'utf8'), base); } catch { /* not a lock cargo reads: it names nothing */ }
      owns.set(cloned, found);
    }
    return owns.get(cloned);
  };
  return repo => {
    const want = repo.toLowerCase();
    return dependents(packages, [want]).some(member => members.has(member.repo))
      || [...members].some(([own, cloned]) => own !== want && ownLock(cloned).some(pkg => pkg.repo === want));
  };
}

const changedNodes = (group, root, clones) => libraries(group).filter(library => kindOf(library) === 'cargo')
  .map(library => ({key: library.module, repo: library.repo.toLowerCase(), dir: path.join(checkout(group, library.repo, root, clones), library.dir)}));

// The members as one workspace above their clones; null when it can't be made or fetched, for the
// caller to test each member's own instead.
async function testTogether(group, members, {root, clones, run, workspaceOf, base, lock, envOf, pinned = [], off = new Set(), platform = ''}) {
  const dir = path.join(clones, workspaceDir), host = new URL(base).hostname.toLowerCase();
  // Every repository the workspace holds: the tested members, the changed ones it patches in
  // (their clones sit in its folder, so cargo would read them as its members too), and the members
  // it doesn't test, whose packages world-pin takes in.
  const repos = new Map(members.map(member => [member.repo, checkout(group, member.repo, root, clones)]));
  for (const member of pinned) if (!repos.has(member.repo)) repos.set(member.repo, member.dir);
  // A changed member this platform doesn't place (off) enters its workspace only when a member it
  // places uses it, patched in as the build takes it, and never enters world-pin: the pin is exactly
  // the platform's members, so a batch changing a member placed elsewhere resolves this platform's
  // features as any other batch does. Run 430 changed music-core, placed on Windows alone, and its
  // rustfft took num-integer's std into Linux's build: 12 crates.io crates compiled again (PIPT-136).
  const unpinned = new Set(), left = new Set(), uses = usedBy(lock, repos, base);
  for (const library of libraries(group)) {
    if (kindOf(library) !== 'cargo' || library.repo === group.repo || repos.has(library.repo)) continue;
    if (off.has(library.repo.toLowerCase())) {
      if (!uses(library.repo)) { left.add(library.repo.toLowerCase()); continue; }
      unpinned.add(library.repo);
    }
    repos.set(library.repo, checkout(group, library.repo, root, clones));
  }
  if (left.size) console.log(`${[...left].join(', ')}: changed, placed off ${platform}, and nothing placed on it uses them, so they stay out of its workspace`);
  if (unpinned.size) console.log(`${[...unpinned].join(', ')}: changed and placed off ${platform}, patched in for the members using them, outside ${pinName}`);
  const pin = pinned.length > 0;
  let restore;
  try {
    // A workspace can't hold two packages of one name (several repositories have an `xtask`): a
    // member the batch doesn't test gives up a package whose name a tested one has.
    const untested = new Set(pinned.map(member => member.repo)), taken = new Set();
    const workspaces = [...repos].map(([repo, cloned]) => {
      let workspace;
      // A member the batch doesn't test whose clone cargo can't read (one left half-fetched) only
      // leaves the pin.
      try { workspace = workspaceOf(cloned); }
      catch (error) { if (!untested.has(repo)) throw error; console.log(`::warning title=World pin incomplete::${repo} left out of ${pinName}: ${error.message}`); return {repo, packages: []}; }
      const packages = untested.has(repo) ? workspace.packages.filter(pkg => !taken.has(pkg.name)) : workspace.packages;
      if (packages.length < workspace.packages.length) console.log(`${repo}: ${workspace.packages.filter(pkg => taken.has(pkg.name)).map(pkg => pkg.name).join(', ')} left out of ${pinName}, named as a package of another member`);
      for (const pkg of packages) taken.add(pkg.name);
      return {repo, ...workspace, packages};
    }).filter(workspace => workspace.packages.length);
    const packagesOf = new Map(workspaces.map(workspace => [workspace.repo, workspace.packages.map(pkg => pkg.name)]));
    // Each package is selected as name@version: a fork's crate (ix/ripgrep's globset 0.4.22+1, kb
    // world-fork-versions-upstream-plus-count) shares its name with the crates.io crate other members
    // use (bat's and lsd's globset 0.4.22), and `-p globset` is ambiguous between them (world batch
    // 32, PIPT-138). The version tells them apart whichever source the lock gives the fork's crate,
    // where a path id would match only a patched-in clone.
    const specs = new Map(workspaces.map(workspace => [workspace.repo, workspace.packages.map(pkg => pkg.version ? `${pkg.name}@${pkg.version}` : pkg.name)]));
    const nodes = [...changedNodes(group, root, clones).filter(node => !left.has(node.repo)), ...workspaces.flatMap(workspace => workspace.packages.map(pkg =>
      ({key: `${host}/${workspace.repo.toLowerCase()}#${pkg.name}`, repo: workspace.repo.toLowerCase(), dir: path.dirname(pkg.manifest)})))];
    const owns = [...repos.values()].map(cloned => path.join(cloned, 'Cargo.lock')).filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8'));
    const {text} = patchFile([lock, ...owns], nodes, null, {self: true});
    const patch = path.resolve(root, workspaceDir, 'world-patch.toml');
    fs.writeFileSync(patch, text);
    restore = makeWorkspace(dir, workspaces.map(workspace => ({repo: workspace.repo, root: workspace.root, unpinned: unpinned.has(workspace.repo), packages: workspace.packages.map(pkg => ({manifest: pkg.manifest, lib: pkg.lib !== false}))})), {lock, config: rootConfig(root), pin});
    console.log(`== world members: ${members.length} tested as one workspace of ${workspaces.reduce((n, workspace) => n + workspace.packages.length, 0)} packages in ${dir}${pin ? `, its features pinned to all ${repos.size - unpinned.size} members (${pinName})` : ''}`);
    const all = Object.assign({}, ...members.map(envOf), hostDebuginfo);
    if (await run(['fetch', '--config', patch], {cwd: dir, env: all}) !== 0) throw new Error("cargo fetch failed in the members' workspace");
    return await testAll(members, packagesOf, {dir, patch, run, env: all, pin, specs});
  } catch (error) {
    console.log(`::warning title=World members tested one by one::${error.message}; each member's own workspace is tested instead`);
    return null;
  } finally {
    // The clones are kept for the next run (members.mjs): each manifest goes back as it was, with
    // its time, so the next checkout finds it unchanged.
    restore?.();
  }
}

// What cargo says on stderr of a `cargo test --no-fail-fast` run, by package: the ones that didn't
// compile (`could not compile `<package>` (lib test)`), which stop the run, and each target whose
// tests failed (`-p <package> --lib`, `--test <name>`, `--doc`, from its "to rerun pass" lines).
export function testFailures(text) {
  const compiled = new Set([...text.matchAll(/could not compile `([^`]+)`/g)].map(match => match[1]));
  const targets = new Map();
  for (const [, spec, target] of text.matchAll(/to rerun pass `-p (\S+)(?: ([^`]+))?`/g)) {
    // A package selected as name@version (testTogether) is read back by its name.
    const pkg = spec.replace(/@.*$/, '');
    if (!targets.has(pkg)) targets.set(pkg, new Set());
    targets.get(pkg).add(target || 'tests');
  }
  return {compiled, targets};
}

// Every member's packages tested in one cargo run, so cargo resolves their features once and
// builds each crate once: a member tested on its own (`-p` its packages) is resolved for its
// packages alone and rebuilds the shared crates in that feature set (run 211's Linux members:
// built once in 715 s, then 1,551 s in all as each member rebuilt). --no-fail-fast runs every
// test target past a failed one, and cargo's stderr names each failed target's package, which
// gives each member its result. A package that doesn't compile stops the run before any test:
// its member fails, and the run goes again without that member. With pin, every run names world-pin
// too (world-workspace.mjs pinFiles), so the runs resolve the same features whichever members are
// left.
// specs (repo -> what -p names, in packagesOf's order) defaults to the names.
export async function testAll(members, packagesOf, {dir, patch, run, env, pin = false, specs = packagesOf}) {
  const outcome = {}, memberOf = new Map(members.flatMap(member => packagesOf.get(member.repo).map(name => [name, member.repo])));
  let left = [...members];
  const began = Date.now();
  while (left.length) {
    let said = '';
    const status = await run(['test', '--locked', '--no-fail-fast', '--config', patch, ...(pin ? ['-p', pinName] : []), ...left.flatMap(member => specs.get(member.repo).flatMap(spec => ['-p', spec]))],
      {cwd: dir, env, stderr: text => { said += text; }});
    const {compiled, targets} = testFailures(said);
    const unbuilt = new Set([...compiled].map(pkg => memberOf.get(pkg)).filter(Boolean));
    if (status !== 0 && compiled.size) {
      // A crate that isn't a member's (a changed member's library the workspace patches in) fails
      // them all: nothing here says whose tests it stopped.
      if (!unbuilt.size || [...compiled].some(pkg => !memberOf.has(pkg))) {
        for (const member of left) outcome[member.repo] = {result: 'fail', failed: [`cargo build: ${[...compiled].join(', ')}`]};
        break;
      }
      for (const repo of unbuilt) outcome[repo] = {result: 'fail', failed: [...compiled].filter(pkg => memberOf.get(pkg) === repo).map(pkg => `${pkg} (build)`)};
      left = left.filter(member => !unbuilt.has(member.repo));
      console.log(`== world members: ${[...unbuilt].join(', ')} didn't build; testing the rest again without them`);
      continue;
    }
    for (const member of left) {
      const failed = packagesOf.get(member.repo).flatMap(pkg => [...(targets.get(pkg) || [])].map(target => `${pkg} ${target}`));
      outcome[member.repo] = {result: failed.length ? 'fail' : 'pass', failed};
    }
    // A failed run that names no package's target: every member's result is unknown, so each fails.
    if (status !== 0 && !targets.size) for (const member of left) outcome[member.repo] = {result: 'fail', failed: ['cargo test']};
    break;
  }
  const took = Math.round((Date.now() - began) / 1000);
  console.log(`== world members: one test run, ${took}s`);
  for (const repo of Object.keys(outcome)) outcome[repo].seconds = took;
  return outcome;
}

// Each member's own workspace, one after another (before PIPT-119, and where the members can't be
// one workspace).
async function testEach(group, members, {root, clones, run, lock, envOf}) {
  const nodes = changedNodes(group, root, clones), outcome = {};
  for (const member of members) {
    const dir = checkout(group, member.repo, root, clones), began = Date.now(), failed = [];
    console.log(`== ${member.repo}: its workspace's tests with the world's Cargo.lock`);
    const ownFile = path.join(dir, 'Cargo.lock'), own = fs.existsSync(ownFile) ? fs.readFileSync(ownFile, 'utf8') : null;
    const {text} = patchFile([lock, own].filter(Boolean), nodes, member.repo.toLowerCase(), {self: true});
    const patch = patchOf(member, root);
    fs.writeFileSync(patch, text);
    fs.writeFileSync(ownFile, lock);
    const env = envOf(member);
    if (await run(['fetch', '--config', patch], {cwd: dir, env}) !== 0) failed.push('cargo fetch');
    else if (await run(['test', '--locked', '--workspace', '--config', patch], {cwd: dir, env}) !== 0) failed.push('cargo test');
    outcome[member.repo] = {result: failed.length ? 'fail' : 'pass', failed, seconds: Math.round((Date.now() - began) / 1000)};
    console.log(`${member.repo}: ${outcome[member.repo].result} (${seconds(began)})`);
  }
  return outcome;
}
