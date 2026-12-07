// A world root's release builds every member from a source folder (ORD-127, ORD-125 piece 2), as
// the batch's test build does (rust/world.mjs, rust/members.mjs), not as a git dependency at the
// lock's commit. Cargo judges a git package by its commit, so any new commit of a member, a README
// alone included, compiled it and every crate above it again; a path package it judges by the
// files its dep-info lists, so a commit changing none of them compiles nothing. The lock stays the
// world's list: each member's kept clone is moved to the commit it names, and a patch puts the
// clone's packages in place of the git ones, in the workspace's .cargo/config.toml too, so the
// root's build script (ix/assemble's `cargo metadata`) reads the same.
//
// The clones are kept beside the release copy (cache.mjs memberClones), moved by git checkout,
// which rewrites only files that differ, so an unchanged member keeps its files' times and is fresh
// to cargo. Each clone also holds, as a local tag, the release tag Forgejo has at its commit: the
// version lives in the tag, not in [package] version, and ix/assemble reads a role's version from
// the tag at its folder's commit.
//
// Then, given the plan's world (rust/world.mjs planWorld), whether the batch changes anything this
// build reads: its root's code or settings, the lock beyond its members' commits, or a file a
// unit of this copy read of a changed member (rust/reads.mjs). When nothing, the release builds
// nothing and says so (release/world-release.mjs), and anvil lands the batch without a release.
import fs from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';
import {server} from '../world.mjs';
import {git, keepClones, cloneDir} from './members.mjs';
import {patchFile} from './patch.mjs';
import {changedFiles, lockPackages} from './world.mjs';
import {reach, readsOf} from './reads.mjs';

// Each repository of ours the lock takes packages from, at the commit it names, and its packages'
// names: [{repo, sha, packages}], sorted.
export function lockMembers(lock, base = server()) {
  const found = new Map();
  for (const pkg of lockPackages(lock, base)) {
    if (!pkg.repo || !pkg.commit) continue;
    if (!found.has(pkg.repo)) found.set(pkg.repo, {repo: pkg.repo, sha: pkg.commit, packages: []});
    const member = found.get(pkg.repo);
    if (member.sha !== pkg.commit) throw new Error(`the lock takes ${pkg.repo} at two commits, ${member.sha.slice(0, 12)} and ${pkg.commit.slice(0, 12)}`);
    member.packages.push(pkg.name);
  }
  return [...found.values()].sort((a, b) => a.repo.localeCompare(b.repo));
}

// Every package folder of a clone, by package name: each Cargo.toml with a [package] name, outside
// target, .git and folders Cargo never builds from.
export function packageDirs(dir) {
  const found = new Map(), todo = [dir];
  while (todo.length) {
    const at = todo.pop();
    let entries;
    try { entries = fs.readdirSync(at, {withFileTypes: true}); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) { if (!['target', '.git', 'node_modules'].includes(entry.name)) todo.push(path.join(at, entry.name)); continue; }
      if (entry.name !== 'Cargo.toml') continue;
      try {
        const name = TOML.parse(fs.readFileSync(path.join(at, entry.name), 'utf8')).package?.name;
        if (typeof name === 'string' && !found.has(name)) found.set(name, at);
      } catch { /* a manifest that doesn't parse names no package */ }
    }
  }
  return found;
}

// The release tags Forgejo has at a commit, from `git ls-remote --tags` (an annotated tag by the
// commit it peels to): a version tag, v1.2.3, or a fork's four-part one, v1.27.0.2.
export function tagsAt(listing, sha) {
  const tags = new Set();
  for (const line of listing.split(/\r?\n/)) {
    const [id, ref] = line.split('\t');
    if (id !== sha || !ref?.startsWith('refs/tags/')) continue;
    const tag = ref.slice('refs/tags/'.length).replace(/\^\{\}$/, '');
    if (/^v\d+(\.\d+){2,3}$/.test(tag)) tags.add(tag);
  }
  return [...tags];
}

// Every member the lock takes, in place from root's kept clones at the lock's commits, each tagged
// with its release tag: the patch's text and the members. url(repo) is its clone URL, env git's.
export async function worldSources(lock, {root, url, env = process.env, run = git, keep = keepClones, base = server(), log = console.log} = {}) {
  const members = lockMembers(lock, base), host = new URL(base).hostname.toLowerCase();
  await keep(root, fetch => fetch(members.map(({repo, sha}) => ({repo, sha})), {url, env, limit: 8}));
  const nodes = [], missing = [];
  await Promise.all(members.map(async member => {
    const dir = cloneDir(root, member.repo), dirs = packageDirs(dir);
    for (const name of member.packages) {
      if (!dirs.has(name)) { missing.push(`${member.repo}#${name}`); continue; }
      nodes.push({key: `${host}/${member.repo}#${name}`, repo: member.repo, dir: dirs.get(name)});
    }
    const tags = tagsAt(await run(['ls-remote', '--tags', url(member.repo)], {env}).catch(() => ''), member.sha);
    for (const tag of tags) await run(['-C', dir, 'tag', '-f', tag, member.sha], {env}).catch(() => {});
  }));
  if (missing.length) throw new Error(`the lock names packages no clone holds at its commit: ${missing.sort().join(', ')}`);
  const {text} = patchFile([lock], nodes, null, {self: true});
  log(`world sources: ${members.length} members, ${nodes.length} packages in place from the clones in ${root}`);
  return {text, members};
}

// Whether the batch changes anything the release builds, by the plan's world: {changed, why}.
// profiles are this copy's build folders; dirOf(repo) a member's clone; changesOf its changed files.
export async function releaseChanged(world, {profiles, url, env, dirOf, changesOf = member => changedFiles(dirOf(member.repo), member, {url, env}), read = readsOf, log = console.log}) {
  if (!world) return {changed: true, why: 'the plan gave no world'};
  if (world.root !== false) return {changed: true, why: "the batch changes the root's own code"};
  if (!world.rootInputs) return {changed: true, why: "the plan didn't read the root's settings and lock against main's"};
  if (world.rootInputs.manifest) return {changed: true, why: "the root's Cargo.toml changes beyond its version"};
  if (world.rootInputs.lock) return {changed: true, why: "the lock changes beyond its members' commits"};
  const changed = world.members.filter(member => member.changed);
  if (changed.some(member => member.from === undefined)) return {changed: true, why: "the plan named no member's commit on main"};
  const reads = read(profiles, changed.map(member => member.repo.toLowerCase()), {log});
  for (const member of changed) {
    const {level, why} = member.from ? reach(reads.get(member.repo.toLowerCase()), await changesOf(member)) : {level: 'lib', why: 'it is new to the world'};
    // The release compiles members' libraries alone: a file only their tests read changes nothing here.
    if (level === 'lib') return {changed: true, why: `${member.repo}: ${why}`};
    log(`  ${member.repo}: ${level ? `only its own tests read it (${why})` : why}`);
  }
  return {changed: false, why: `none of the ${changed.length} changed members' files is one this build reads`};
}
