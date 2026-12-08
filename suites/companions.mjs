// A pull request's companions (MQ-13, ATT-55): the open pull requests in other repositories it
// depends on, through Forgejo's own issue dependencies, which may cross repositories, and theirs
// in turn. A set of pull requests that land as one is declared that way: a user's pull request
// depends on its library's. Each pull request of the set is built and tested with its upstream
// companions applied, as the set would be once landed: rust/test.mjs builds with every companion
// crate its Cargo.lock names patched to the companion's head (rust/group.mjs's patch file), and
// go/test.mjs in a go.work holding every companion module its go.mod requires. A pull request
// with no companions builds as it always has.
//
// The suites' scope jobs (go, rust) read the closure once (readCompanions), give it to the test
// jobs as their companions output, and put each companion's head in the test checks' fingerprints
// (fingerprints.mjs), so a pass is never reused across a companion's push. The test jobs clone the
// heads it names and build with them (go/companions.mjs, rust/companions.mjs). This module reads
// the network and the language modules don't import it back, so the scope job (inputs.mjs) can.
//
// A dependency on an issue, or on a pull request that has merged or closed, is no companion: a
// merged one's change is on its main already. One in the same repository as the pull request
// that names it is a stack of that repository's own changes, not a companion, and isn't followed.
// A set holds one pull request per repository, so two open ones of a repository are refused, as
// is a dependency the job's token can't read, rather than testing without it. A set spans only
// repositories carrying anvil-sets (topics.mjs setsTopic), as merge-queue's do: a dependency on a
// pull request of a repository without it is no companion: the pull request is tested without
// it, and Forgejo's dependency block holds it until that one lands or closes. The job says so as
// a warning, in the words merge-queue's held status and log use.
//
// The C suite reads them with sameOwner (ORD-186): a C port of a repository in the frozen Rust
// world opens held, outside every queue, until the C anvil takes over (kb c-world-birth-playbook),
// and C ports carry ci-c alone, so a dependency on a pull request of a repository of the pull
// request's own owner (ix) is a companion whether or not it carries anvil-sets: a held port builds
// against the held ports it uses (c/uses.mjs). A dependency of another owner still needs it.
import os from 'node:os';
import path from 'node:path';
import {request} from './lib.mjs';
import {setsTopic} from './topics.mjs';

export const server = (env = process.env) => (env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');
const repoName = /^[\w.-]+\/[\w.-]+$/;
const commit = /^[0-9a-f]{40,64}$/;

// The companions as the scope job gives them ([{repo, number, sha}], JSON): none when empty.
export function parseCompanions(text = process.env.COMPANIONS) {
  if (text === undefined || text === '') return [];
  let list;
  try { list = JSON.parse(text); } catch { throw new Error(`companions aren't JSON: ${text.slice(0, 200)}`); }
  if (!Array.isArray(list)) throw new Error('companions must be a list of {repo, number, sha}');
  for (const [i, entry] of list.entries()) {
    const keys = Object.keys(entry || {}).sort().join(',');
    if (keys !== 'number,repo,sha' || !repoName.test(entry.repo) || !Number.isSafeInteger(entry.number) || entry.number < 1 || !commit.test(entry.sha)) throw new Error(`companions[${i}] must be {repo: owner/name, number, sha}, not ${JSON.stringify(entry)}`);
  }
  if (new Set(list.map(entry => entry.repo.toLowerCase())).size !== list.length) throw new Error('companions name a repository twice');
  return list;
}

// Every page of a Forgejo list, until one comes back empty (the server caps a page's size).
async function pages(get, url, token) {
  const all = [];
  for (let page = 1; ; page++) {
    const items = await get(`${url}${url.includes('?') ? '&' : '?'}limit=50&page=${page}`, {token});
    if (!Array.isArray(items)) throw new Error(`${new URL(url).pathname}: expected a list`);
    if (!items.length) return all;
    all.push(...items);
  }
}

// The pull request's companions, from the Forgejo API with the job's read token (repository and
// issue reads): each open pull request in another repository it depends on, and theirs in turn,
// at its head. Sorted by repository.
export async function readCompanions({repo, number, token, get = request, base = server(), log = console.log, sameOwner = false}) {
  if (!repoName.test(repo || '')) throw new Error(`the pull request's repository must be owner/name, not ${repo}`);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`the pull request's number must be a number, not ${number}`);
  const api = name => `${base}/api/v1/repos/${name}`;
  const key = (name, n) => `${name.toLowerCase()}#${n}`;
  const seen = new Set([key(repo, number)]), queue = [{repo, number}], found = new Map(), inSets = new Map();
  const owner = repo.split('/')[0].toLowerCase();
  const takesPart = async name => {
    if (sameOwner && name.split('/')[0].toLowerCase() === owner) return true;
    if (!inSets.has(name.toLowerCase())) inSets.set(name.toLowerCase(), Boolean((await get(`${api(name)}/topics?limit=50`, {token}))?.topics?.includes(setsTopic)));
    return inSets.get(name.toLowerCase());
  };
  while (queue.length) {
    const at = queue.shift(), where = `${at.repo}#${at.number}`;
    for (const dependency of await pages(get, `${api(at.repo)}/issues/${at.number}/dependencies`, token)) {
      const name = dependency.repository?.full_name;
      if (!name || !dependency.number) throw new Error(`${where} depends on an issue the job's token can't read`);
      if (!dependency.pull_request) continue;
      const id = `${name}#${dependency.number}`;
      if (dependency.state !== 'open') { console.log(`${where} depends on ${id}, ${dependency.pull_request.merged ? 'merged' : 'closed'}: not a companion`); continue; }
      if (name.toLowerCase() === at.repo.toLowerCase()) { console.log(`${where} depends on ${id} in its own repository: a stack, not a companion`); continue; }
      if (seen.has(key(name, dependency.number))) continue;
      seen.add(key(name, dependency.number));
      if (!(await takesPart(name))) { log(`::warning::${where} depends on ${id}, whose repository lacks ${setsTopic}: no companion, so Forgejo holds it until ${id} lands or closes`); continue; }
      if (name.toLowerCase() === repo.toLowerCase() || found.has(name.toLowerCase())) {
        const other = name.toLowerCase() === repo.toLowerCase() ? `${repo}#${number}` : `${found.get(name.toLowerCase()).repo}#${found.get(name.toLowerCase()).number}`;
        throw new Error(`${id} and ${other} are both in ${repo}#${number}'s set: a set holds one pull request per repository`);
      }
      const pull = await get(`${api(name)}/pulls/${dependency.number}`, {token});
      if (!commit.test(pull?.head?.sha || '')) throw new Error(`${id}: no head commit`);
      found.set(name.toLowerCase(), {repo: name, number: dependency.number, sha: pull.head.sha});
      console.log(`${where} depends on ${id}, at ${pull.head.sha.slice(0, 12)}: a companion`);
      queue.push({repo: name, number: dependency.number});
    }
  }
  return [...found.values()].sort((a, b) => a.repo.localeCompare(b.repo));
}

// Where the companions are cloned, outside the job's checkout (as rust/group.mjs's clones are), so
// neither a Cargo workspace nor `go ... ./...` in the checkout takes them for its own; the patch
// files and the go.work are written there too.
export const companionsDir = (env = process.env) => path.join(env.RUNNER_TEMP || os.tmpdir(), 'companions');
