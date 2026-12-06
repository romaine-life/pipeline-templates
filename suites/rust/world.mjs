// The world batch's member tests (PIPT-108; kb world-member-prs-no-own-build).
//
// A world member's pull request runs no build or test of its own (PIPT-107): the world's batch,
// anvil's group test of the root (ordos) with every changed member's crates as its libraries, is
// its test. That build runs the root's own tests, and the root's workspace is the root alone, so a
// member's own tests would run nowhere. Here the same batch also runs, for every member it
// changes and every member whose crates depend on a changed one, that member's own workspace tests
// (cargo test --workspace, as its rust suite ran them) with the world's Cargo.lock, on the
// platforms its topics name, in the batch's one build folder.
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
import {spawnSync} from 'node:child_process';
import TOML from '@iarna/toml';
import {config} from '../config.mjs';
import {testJobs} from '../inputs.mjs';
import {request} from '../lib.mjs';
import {declaresWorld, server} from '../world.mjs';
import {cloneRepositories, libraries, kindOf, workspaceDir} from '../go/group.mjs';
import {checkout, defaultClones, gba, patchFile} from './patch.mjs';
import {rustEnvironment} from './environment.mjs';
import {testToolEnvironment} from './tools.mjs';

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
export async function planWorld(group, lock, topicsOf, base = server(), lockOf = async () => null) {
  const changed = new Map();
  for (const library of libraries(group)) if (kindOf(library) === 'cargo' && library.repo !== group.repo && !changed.has(library.repo.toLowerCase())) changed.set(library.repo.toLowerCase(), {repo: library.repo, sha: library.sha, changed: true});
  const packages = lockPackages(lock, base), found = new Map();
  for (const member of [...dependents(packages, changed.keys()), ...await lockDependents(packages, changed.keys(), lockOf, base)]) if (!found.has(member.repo)) found.set(member.repo, member);
  const members = [...changed.values(), ...[...found.values()].sort((a, b) => a.repo.localeCompare(b.repo)).map(member => ({...member, changed: false}))];
  const topics = await mapLimit(members, 8, member => topicsOf(member.repo));
  return {members: members.map((member, i) => placeMember(member, topics[i]))};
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

// The plan's world output, as the jobs read it back: '' (no world batch) is none.
export function parseWorld(text) {
  if (!text) return null;
  const world = JSON.parse(text);
  if (!Array.isArray(world?.members)) throw new Error('WORLD must be the plan\'s world output: {"members":[...]}');
  return world;
}

export function describeWorld(world) {
  const changed = world.members.filter(member => member.changed).length;
  console.log(`world batch: ${changed} changed members and ${world.members.length - changed} depending on them, each tested with the world's Cargo.lock`);
  for (const member of world.members) {
    const where = member.skip || [member.linux && `linux${Object.keys(member.services).length ? ` with ${Object.keys(member.services).join(', ')}` : ''}`, member.windows && 'windows'].filter(Boolean).join(' and ');
    console.log(`  ${member.repo} at ${member.sha.slice(0, 12)}${member.changed ? ' (changed)' : ''}: ${where}`);
  }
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
export async function prepareWorld(group, world, platform, {root = '.', clones = defaultClones(), url, env} = {}) {
  fs.mkdirSync(path.join(root, workspaceDir), {recursive: true});
  fs.copyFileSync(path.join(root, 'Cargo.lock'), worldLockFile(root));
  const repos = world.members.filter(member => member[platform] && !member.changed).map(({repo, sha}) => ({repo, sha}));
  if (repos.length) await cloneRepositories(repos, {root: clones, url, env});
  console.log(`${platform}: ${world.members.filter(member => member[platform]).length} world members to test (${repos.length} cloned at the world's commits)`);
}

const seconds = started => `${Math.round((Date.now() - started) / 1000)}s`;
function cargo(args, {cwd, env}) {
  console.log(`$ cargo ${args.join(' ')}`);
  const result = spawnSync('cargo', args, {cwd, env, stdio: 'inherit'});
  if (result.error) throw result.error;
  return result.status;
}

// Each world member's own tests on platform, after the root's: its workspace, with the world's
// lock in place of its own and the changed members patched in, in the root's build folder. Returns
// {repo: {result, failed, seconds}}.
export function testWorld(group, world, platform, {root = '.', clones = defaultClones(), jobs = 4, run = cargo} = {}) {
  const tested = world.members.filter(member => member[platform]);
  if (!tested.length) return {};
  const lock = fs.readFileSync(worldLockFile(root), 'utf8'), started = Date.now();
  rustEnvironment(process.env.PRIVATE_GIT_TOKEN, lock);
  const shared = {...process.env, CARGO_BUILD_JOBS: String(jobs), CARGO_TARGET_DIR: path.resolve(root, workspaceDir, `target-${platform}`)};
  const nodes = libraries(group).filter(library => kindOf(library) === 'cargo')
    .map(library => ({key: library.module, repo: library.repo.toLowerCase(), dir: path.join(checkout(group, library.repo, root, clones), library.dir)}));
  const outcome = {};
  for (const member of tested) {
    const dir = checkout(group, member.repo, root, clones), began = Date.now(), failed = [];
    console.log(`== ${member.repo}: its workspace's tests with the world's Cargo.lock`);
    if (!fs.existsSync(path.join(dir, 'Cargo.toml'))) failed.push('no Cargo.toml at its root, where its rust suite tests');
    else if (gba(dir)) console.log(`${member.repo}: a GBA crate, built for the console alone; no host tests`);
    else {
      const ownFile = path.join(dir, 'Cargo.lock'), own = fs.existsSync(ownFile) ? fs.readFileSync(ownFile, 'utf8') : null;
      const {text} = patchFile([lock, own].filter(Boolean), nodes, member.repo.toLowerCase(), {self: true});
      const patch = patchOf(member, root);
      fs.writeFileSync(patch, text);
      fs.writeFileSync(ownFile, lock);
      const env = {...shared, ...(platform === 'linux' ? testToolEnvironment(member.tools) : {})};
      if (run(['fetch', '--config', patch], {cwd: dir, env}) !== 0) failed.push('cargo fetch');
      else if (run(['test', '-j', String(jobs), '--locked', '--workspace', '--config', patch], {cwd: dir, env}) !== 0) failed.push('cargo test');
    }
    outcome[member.repo] = {result: failed.length ? 'fail' : 'pass', failed, seconds: Math.round((Date.now() - began) / 1000)};
    console.log(`${member.repo}: ${outcome[member.repo].result} (${seconds(began)})`);
  }
  console.log(`== ${platform}: world members' tests (${tested.length}, ${seconds(started)} in all)`);
  for (const [repo, {result, failed, seconds: took}] of Object.entries(outcome)) console.log(`${result.padEnd(4)}  ${repo} (${took}s)${failed.length ? `: ${failed.join(', ')}` : ''}`);
  return outcome;
}
