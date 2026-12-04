// A pull request's upstream companions (../companions.mjs) as rust/test.mjs builds with them: the
// patch file rust/group.mjs writes for a group, over the companion crates a workspace's Cargo.lock
// names, each at its companion's head.
import fs from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';
import {companionsDir, parseCompanions, server} from '../companions.mjs';
import {cloneCompanions, named, trackedFiles} from '../go/companions.mjs';
import {lockSources, nodeParts, patchFile} from './group.mjs';

// A companion's crates as the group's nodes ({key, repo, dir}, rust/group.mjs): each Cargo.toml's
// [package], keyed by the server's host and the repository, as a Cargo.lock's git source names it.
export function cargoNodes(companion, files, read, host = new URL(server()).hostname) {
  const nodes = new Map();
  for (const file of named(files, 'Cargo.toml')) {
    let manifest;
    try { manifest = TOML.parse(read(file)); } catch (error) { throw new Error(`${companion.repo} ${file} isn't TOML: ${error.message}`); }
    const name = manifest.package?.name;
    if (typeof name !== 'string') continue;
    const key = `${host}/${companion.repo}#${name}`;
    if (nodes.has(key)) throw new Error(`${companion.repo}: ${nodes.get(key).file} and ${file} both name the crate ${name}`);
    nodes.set(key, {key, repo: companion.repo, dir: path.join(companion.dir, path.posix.dirname(file)), file});
  }
  return [...nodes.values()].map(({file, ...node}) => node);
}

// A workspace's patch file for its Cargo.lock: rust/group.mjs's, over the companion crates the lock
// names from their repositories. Returns its text, '' when the lock names none.
export function companionPatch(lock, nodes, repo) {
  const sources = lockSources(lock);
  const used = nodes.filter(node => { const {repo: from, package: name} = nodeParts(node.key); return sources.some(source => source.repo === from && source.name === name); });
  return patchFile(lock, used, repo);
}

// For each Cargo workspace folder the test runs in (relative to the checkout), the patch file
// putting the companions in place, for cargo's --config: only the folders whose Cargo.lock names a
// companion crate. Nothing, and no clone, without companions.
export async function cargoCompanions(folders, {list = parseCompanions(), repo = process.env.GITHUB_REPOSITORY, clones = companionsDir(), token = process.env.PRIVATE_GIT_TOKEN, url, env, root = '.'} = {}) {
  const patches = new Map();
  if (!list.length) return patches;
  const cloned = await cloneCompanions(list, {clones, token, url, env});
  const nodes = cloned.flatMap(companion => cargoNodes(companion, trackedFiles(companion.dir), file => fs.readFileSync(path.join(companion.dir, file), 'utf8')));
  for (const folder of folders) {
    const lock = path.join(root, folder, 'Cargo.lock');
    if (!fs.existsSync(lock)) continue;
    const {text, nodes: patched} = companionPatch(fs.readFileSync(lock, 'utf8'), nodes, repo);
    const where = folder === '.' ? 'the workspace' : folder;
    if (!text) { console.log(`${where}: its Cargo.lock names no companion crate`); continue; }
    const file = path.join(clones, `patch-${folder === '.' ? 'root' : folder.split('/').join('.')}.toml`);
    fs.writeFileSync(file, text);
    patches.set(folder, file);
    console.log(`${where}: built with ${patched.map(node => node.key).join(', ')}\n${text}`);
  }
  return patches;
}

