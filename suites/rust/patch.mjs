// The Cargo patch the group test builds a workspace with (rust/group.mjs, rust/world.mjs): where
// each repository is checked out, and the `[patch."<url>"]` file putting the group's crates in
// place of the git dependencies a Cargo.lock records. Its own module so that rust/world.mjs, which
// rust/group.mjs runs, reads it without importing rust/group.mjs back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import TOML from '@iarna/toml';
import {cargoNode, workspaceDir} from '../go/group.mjs';
import {gbaFolders} from './gba.mjs';

// A git URL's repository, as a node names it: host and path, lowercased, with no scheme, user,
// port, `.git` or trailing slash. A lock's `https://forgejo.romaine.life/ordos/logline.git`
// and `ssh://git@forgejo.romaine.life/ordos/logline` are both
// forgejo.romaine.life/ordos/logline.
export function repoOf(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const route = decodeURIComponent(parsed.pathname).replace(/\/+$/, '').replace(/\.git$/, '').replace(/^\/+/, '');
  return `${parsed.hostname}/${route}`.toLowerCase();
}
// Cargo's own name for a git source, by which it matches a patch to a dependency (its
// CanonicalUrl): no trailing slash or `.git`, and GitHub's lowercased. Two spellings Cargo takes
// for one source are one table in the patch file.
export function cargoCanonical(url) {
  let text = url.replace(/\/+$/, '').replace(/\.git$/, '');
  if (/^[a-z+]+:\/\/(?:[^@/]*@)?github\.com\//i.test(text)) text = text.toLowerCase();
  return text;
}

// The git sources a Cargo.lock records: each package from git, with the URL as the lock spells it
// (its `git+` prefix, query and commit fragment cut) and the repository that URL names.
export function lockSources(text) {
  let lock;
  try { lock = TOML.parse(text); } catch (error) { throw new Error(`Cargo.lock isn't TOML: ${error.message}`); }
  return (lock.package || []).filter(pkg => typeof pkg.source === 'string' && pkg.source.startsWith('git+')).map(pkg => {
    const url = pkg.source.slice(4).replace(/[?#].*$/, '');
    return {name: pkg.name, url, repo: repoOf(url)};
  });
}

// A node's repository and package: forgejo.romaine.life/ordos/logline#logline.
export function nodeParts(key) {
  const match = key.match(cargoNode);
  if (!match) throw new Error(`${key} isn't a Cargo node`);
  return {repo: match[1].toLowerCase(), package: match[2]};
}

// TOML's basic string, which JSON's escapes are a subset of.
const quote = text => JSON.stringify(text);
// A member workspace's patch file, from its Cargo.lock and the group's nodes ({key, repo, dir}, dir
// absolute; repo the owner/name it is cloned from): one `[patch."<url>"]` table per URL the lock
// spells a node's repository with, copied verbatim, holding `<package> = { path = "<dir>" }` for
// every group node in that repository. The member's own nodes are its workspace's, so none of them.
// Returns the text ('' when the lock names no node's repository) and the patched nodes. lock may be
// several locks, whose spellings are all patched. A world member's own nodes are patched too
// (self, rust/world.mjs): in the world one copy of each crate is built, its own included.
export function patchFile(lock, nodes, member, {self = false} = {}) {
  const sources = [lock].flat().flatMap(lockSources), tables = new Map(), patched = new Map();
  for (const node of nodes) {
    if (node.repo === member && !self) continue;
    const {repo, package: name} = nodeParts(node.key);
    for (const source of sources.filter(source => source.repo === repo)) {
      const canonical = cargoCanonical(source.url);
      if (!tables.has(canonical)) tables.set(canonical, {url: source.url, entries: new Map()});
      tables.get(canonical).entries.set(name, node.dir);
      patched.set(node.key, node);
    }
  }
  const text = [...tables.values()].sort((a, b) => a.url.localeCompare(b.url)).map(({url, entries}) =>
    `[patch.${quote(url)}]\n${[...entries].sort(([a], [b]) => a.localeCompare(b)).map(([name, dir]) => `${name} = { path = ${quote(dir.split(path.sep).join('/'))} }\n`).join('')}`).join('\n');
  return {text, nodes: [...patched.values()]};
}

// Where a repository is checked out: the tested pull request's is the job's checkout, root; any
// other is cloned under <clones>/_group/<owner>/<name> (go/group.mjs cloneRepositories). The clones
// sit outside the checkout: cargo takes the nearest Cargo.toml above a package with a [workspace]
// as its workspace, so a member that is a lone package (tuimail), cloned inside a library checkout
// that is a workspace (logline), would be read as a stray member of the library's workspace.
export const defaultClones = (env = process.env) => path.join(env.RUNNER_TEMP || os.tmpdir(), 'rust-group');
export const checkout = (group, repo, root, clones) => path.resolve(repo === group.repo ? root : path.join(clones, workspaceDir, ...repo.split('/')));

// A GBA crate (rust/gba.mjs) builds for the console alone; its own pull request lints it in its
// folder and runs no host tests, so the group leaves it out, as rust/test.mjs does.
export function gba(dir) {
  const file = path.join(dir, '.cargo', 'config.toml');
  return gbaFolders(fs.existsSync(file) ? ['.cargo/config.toml'] : [], () => fs.readFileSync(file, 'utf8')).includes('.');
}
