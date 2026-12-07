// Whether a repository is a member of a world (PIPT-107; merge-queue's world queue, MQ-28; kb
// world-queue-batches-one-event), read as merge-queue (anvil) reads it, so no list is kept by hand:
// a world's root is a live repository of ours carrying anvil-cargo whose root Cargo.toml declares
// `[package.metadata.anvil] world = true` on its default branch (ordos), and its members are the
// repositories its Cargo.lock there takes a package from by git, the root aside.
//
// A member's change is checked in its root's tree, the world's build (Nelson, 2026-12-05, ORD-46):
// its pull request's rust suite runs no build or test job of its own, since the world batch builds
// the root once on each platform with the change in place (inputs.mjs). So is the root's own
// change (PIPT-120): merge-queue sends the root's pull requests through the same batch (its rootOf
// names a root as its own world), which tests the root's tree and builds its release (PIPT-108,
// PIPT-114), so the root's pull request builds neither again.
import {request} from './lib.mjs';
import TOML from '@iarna/toml';

export const cargoTopic = 'anvil-cargo';
const owners = ['romaine-life', 'nelsong6', 'ordos', 'ix'];
export const server = (env = process.env) => (env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');

// The runner label of the machine that builds the world on Windows (PIPT-123, nelsong6/forgejo-runner
// NFR-5: upstairspc's runner). Kept build folders are per machine, so the root's Windows test,
// check-build and release and a world batch's Windows jobs all run there, where its copies stay warm:
// batch 209 landed on the other runner, whose ordos copy was a day old, and compiled cold.
export const worldRunner = 'world-build';
// The runner a repository's Windows builds ask for: the world's for a world root, else any.
export const windowsRunner = manifest => declaresWorld(manifest) ? worldRunner : 'windows-latest';

// What a root Cargo.toml says of its world: true at a root that holds the world's lock, the
// owner/name of that root at a launcher (PIPT-125, `world = "ix/ix"`), else null.
function worldDeclared(text) {
  if (!text) return null;
  let manifest;
  try { manifest = TOML.parse(text); } catch { return null; }
  const world = manifest?.package?.metadata?.anvil?.world;
  if (world === true) return true;
  return typeof world === 'string' && /^[\w.-]+\/[\w.-]+$/.test(world) ? world : null;
}

// Whether a root Cargo.toml declares a world.
export const declaresWorld = text => worldDeclared(text) !== null;

// The repositories (owner/name, lowercased) a root's Cargo.lock takes a package from by git on
// this Forgejo.
// A git source's repository as merge-queue reads it (lockURL, homeOf): host and path lowercased,
// with no scheme, query, commit, `.git` or trailing slash. Read here, not through rust/group.mjs,
// whose imports reach inputs.mjs, which imports this.
export function lockRepositories(lock, base = server()) {
  let parsed;
  try { parsed = TOML.parse(lock); } catch (error) { throw new Error(`the world's Cargo.lock isn't TOML: ${error.message}`); }
  const host = new URL(base).hostname.toLowerCase(), found = new Set();
  for (const pkg of parsed.package || []) {
    if (typeof pkg.source !== 'string' || !pkg.source.startsWith('git+')) continue;
    let url;
    try { url = new URL(pkg.source.slice(4).replace(/[?#].*$/, '')); } catch { continue; }
    if (url.hostname.toLowerCase() !== host) continue;
    found.add(decodeURIComponent(url.pathname).replace(/\/+$/, '').replace(/\.git$/, '').replace(/^\/+/, '').toLowerCase());
  }
  return [...found].sort();
}

// The root of the world repo is in ('' for none), with every root found: a root names itself, as
// merge-queue's rootOf does, since its pull requests are checked in its world's batch too.
export async function worldOf(repo, {token, get = request, base = server(), log = console.log} = {}) {
  const roots = [];
  for (let page = 1; ; page++) {
    const result = await get(`${base}/api/v1/repos/search?q=${cargoTopic}&topic=true&limit=50&page=${page}`, {token});
    const data = result?.data;
    if (!Array.isArray(data)) throw new Error('Forgejo returned no repository list');
    roots.push(...data.filter(r => !r.archived && !r.mirror && owners.includes(r.owner?.login) && (r.topics || []).includes(cargoTopic)));
    if (data.length < 50) break;
  }
  // A file on a repository's default branch: the one the search gave, or, for a root a launcher
  // names (which keeps no Cargo.toml, so the search doesn't find it), the branch Forgejo serves
  // when none is named.
  const raw = (full, branch, file) => get(`${base}/api/v1/repos/${full}/raw/${file}${branch ? `?ref=${encodeURIComponent(branch)}` : ''}`, {token, allow404: true, text: true});
  const manifests = await Promise.all(roots.map(r => raw(r.full_name, r.default_branch, 'Cargo.toml')));
  const want = repo.toLowerCase();
  for (const [i, root] of roots.entries()) {
    const declared = worldDeclared(manifests[i]);
    if (declared === null) continue;
    // A launcher's world is the root it names, which holds the lock; its own pull requests are
    // checked in that world's batch, as the root's are.
    const named = declared === true ? null : declared;
    const world = named || root.full_name;
    if (root.full_name.toLowerCase() === want || world.toLowerCase() === want) { log(`${repo} is ${world.toLowerCase() === want ? "its world's root" : `${world}'s launcher`}`); return world; }
    const lock = named ? await raw(named, roots.find(r => r.full_name.toLowerCase() === named.toLowerCase())?.default_branch, 'Cargo.lock') : await raw(root.full_name, root.default_branch, 'Cargo.lock');
    if (!lock) throw new Error(named ? `${root.full_name} names ${named} as its world, which keeps no Cargo.lock, the world's list` : `${root.full_name} declares a world but keeps no Cargo.lock, the world's list`);
    if (lockRepositories(lock, base).includes(want)) { log(`${repo} is in ${world}'s world (its Cargo.lock takes it)`); return world; }
  }
  log(`${repo} is in no world`);
  return '';
}
