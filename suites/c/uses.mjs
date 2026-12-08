// The components a C component uses, on its pull request (ORD-154; kb c-world-component-artifacts,
// world-components-no-version-pins, pr-sets-every-layer). A component names what it uses in a
// file `uses` at its root, one `<owner/repo>` a line with # comments, and no versions: a
// neighbour is named by its repository alone, and the world says which of its versions is built.
//
// The scope job resolves each use, and each use's own uses in turn, to one source:
//   companion  an open pull request of that repository this one depends on (companions.mjs), at
//              its head: a use changed in the same change is built as the set would land.
//   list       the use's line on the world's list, its root's release/components on its main
//              (`<owner/repo> v<version> sha256:<build-layer digest>`), pulled by digest with
//              `ammon pull`: the component's OCI artifact.
//   main       the use's main (the pool), for a use the list doesn't name. Before the birth that
//              is every use: the list is empty until the birth publishes each component once
//              (kb c-world-birth-playbook), and the mains are what it publishes.
// The resolution is in c.test's fingerprint, so a pass is never reused after a use moves. The
// test job puts each use where Ammon reads it and builds with `--with owner/repo=<folder>`, Ammon's
// overlay, so only the closure is compiled and only the pull request's own tests run.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {childEnvironment, request} from '../lib.mjs';
import {parseComponents, listFile} from './list.mjs';

export const usesFile = 'uses';
const repoPattern = /^[\w.-]+\/[\w.-]+$/, shaPattern = /^[0-9a-f]{40,64}$/;
export const server = (env = process.env) => (env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');

// A `uses` file: the repositories named, one a line, blank lines and # comments aside. A name
// given twice, or one that isn't owner/repo, is refused.
export function parseUses(text, where = usesFile) {
  const uses = [], seen = new Set();
  for (const [n, raw] of String(text ?? '').split(/\r?\n/).entries()) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (!repoPattern.test(line)) throw new Error(`${where} line ${n + 1} isn't <owner/repo>: ${raw.trim()}`);
    if (seen.has(line.toLowerCase())) throw new Error(`${where} names ${line} twice`);
    seen.add(line.toLowerCase());
    uses.push(line);
  }
  return uses;
}

// The world a component is in: its owner's root, named as the owner (ix/ix for ix/platform), the
// one repository a world's list lives in (kb world-root-holds-no-code).
export const rootOf = repo => `${repo.split('/')[0]}/${repo.split('/')[0]}`;

// The resolved uses as the scope job hands them on (JSON): [{repo, from: companion|list|main,
// sha (companion, main) or version and digest (list)}], checked.
export function parseResolved(text) {
  if (text === undefined || text === '') return null;
  let list;
  try { list = JSON.parse(text); } catch { throw new Error(`uses aren't JSON: ${String(text).slice(0, 200)}`); }
  if (!Array.isArray(list)) throw new Error('uses must be a list');
  for (const [i, use] of list.entries()) {
    const ok = repoPattern.test(use?.repo || '') && (
      (['companion', 'main'].includes(use.from) && shaPattern.test(use.sha || '')) ||
      (use.from === 'list' && /^[\w.+-]+$/.test(use.version || '') && /^sha256:[0-9a-f]{64}$/.test(use.digest || '')));
    if (!ok) throw new Error(`uses[${i}] can't be read: ${JSON.stringify(use)}`);
  }
  return list;
}

// Each use of repo's `uses` text, and theirs in turn, resolved: a companion's head first, then the
// world's list, then the use's main. companions are the pull request's ([{repo, number, sha}]).
// get is lib.mjs request with the job's read token. Sorted by repository.
export async function resolveUses({repo, text, companions = [], token, get = request, base = server(), log = console.log}) {
  const own = parseUses(text);
  if (!own.length) return [];
  const api = name => `${base}/api/v1/repos/${name}`;
  const root = rootOf(repo);
  const listText = await get(`${api(root)}/raw/${listFile}`, {token, allow404: true, text: true});
  const listed = new Map(parseComponents(listText || '').map(entry => [entry.repo.toLowerCase(), entry]));
  log(listText === null ? `${root} has no ${listFile} on its main: every use is taken from a companion or its main` : `${root}'s ${listFile} lists ${listed.size} component${listed.size === 1 ? '' : 's'}`);
  const byRepo = new Map(companions.map(companion => [companion.repo.toLowerCase(), companion]));
  const resolved = new Map(), queue = own.map(name => ({name, by: repo}));
  while (queue.length) {
    const {name, by} = queue.shift(), key = name.toLowerCase();
    if (key === repo.toLowerCase()) throw new Error(`${by}'s ${usesFile} names ${repo}, the component being built`);
    if (resolved.has(key)) continue;
    let use, ref;
    const companion = byRepo.get(key), entry = listed.get(key);
    if (companion) {
      use = {repo: companion.repo, from: 'companion', sha: companion.sha};
      ref = companion.sha;
    } else if (entry) {
      use = {repo: entry.repo, from: 'list', version: entry.version, digest: entry.digest};
      ref = entry.version;
    } else {
      const info = await get(api(name), {token, allow404: true});
      if (!info) throw new Error(`${by}'s ${usesFile} names ${name}, which isn't a repository the job can read`);
      const branch = await get(`${api(info.full_name)}/branches/${encodeURIComponent(info.default_branch)}`, {token});
      const sha = branch?.commit?.id;
      if (!shaPattern.test(sha || '')) throw new Error(`${name}'s ${info.default_branch} names no commit`);
      use = {repo: info.full_name, from: 'main', sha};
      ref = sha;
      // A renamed repository answers to its old name: the use is built under its own, and the
      // name as written is kept so the uses check reads it as that use.
      if (info.full_name.toLowerCase() !== key) {
        use.named = name;
        log(`::warning title=A use renamed::${by}'s ${usesFile} names ${name}, which is now ${info.full_name}; name it so`);
      }
    }
    if (resolved.has(use.repo.toLowerCase())) { resolved.set(key, null); continue; }
    resolved.set(key, use);
    if (use.repo.toLowerCase() !== key) resolved.set(use.repo.toLowerCase(), null);
    log(`uses ${use.repo}: ${use.from === 'list' ? `${use.version} from ${root}'s list` : `${use.from === 'companion' ? `its pull request #${companion.number}` : 'its main'} at ${use.sha.slice(0, 12)}`}${by === repo ? '' : ` (through ${by})`}`);
    const theirs = await get(`${api(use.repo)}/raw/${usesFile}?ref=${encodeURIComponent(ref)}`, {token, allow404: true, text: true});
    for (const next of parseUses(theirs, `${use.repo}'s ${usesFile}`)) queue.push({name: next, by: use.repo});
  }
  return [...resolved.values()].filter(Boolean).sort((a, b) => a.repo.localeCompare(b.repo));
}

// The uses file's names as the repositories they resolved to (a renamed one by its own name).
export const canonicalUses = (declared, uses) => declared.map(name => uses.find(use => (use.named || use.repo).toLowerCase() === name.toLowerCase())?.repo ?? name);

// The read token's git access to this Forgejo, as go/group.mjs fetchAccess gives it.
function gitAccess(token, base = server()) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {url: repo => `${base}/${repo}.git`,
    env: {GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${base}/.extraheader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`}};
}

const git = (args, env) => new Promise((resolve, reject) => {
  const child = spawn('git', args, {env: childEnvironment(env), stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true});
  child.on('error', reject);
  child.on('close', status => status === 0 ? resolve() : reject(new Error(`git ${args.slice(-2).join(' ')} exited ${status}`)));
});

// Each {repo, sha} cloned at its commit into root/<owner>/<repo>, alone (a shallow fetch of that
// one commit), four at once.
async function cloneAt(repos, root, {url, env}) {
  const queue = [...repos], failures = [];
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const dir = path.join(root, ...next.repo.split('/')), started = Date.now();
      try {
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        await git(['init', '-q', dir], env);
        await git(['-C', dir, 'fetch', '-q', '--depth', '1', '--no-tags', url(next.repo), next.sha], env);
        await git(['-C', dir, '-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD'], env);
        console.log(`cloned ${next.repo} at ${next.sha.slice(0, 12)} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      } catch (error) { failures.push(`${next.repo}: ${error.message}`); }
    }
  };
  await Promise.all(Array.from({length: 4}, work));
  if (failures.length) throw new Error(`couldn't fetch every use:\n${failures.join('\n')}`);
}

// Whether a folder holds a component Ammon reads (its default description): headers others read,
// or units.
export const hasC = dir => fs.existsSync(path.join(dir, 'include')) || (fs.existsSync(path.join(dir, 'src')) && fs.readdirSync(path.join(dir, 'src')).some(file => file.endsWith('.c')));

// Each use put in folder: a companion or main cloned at its commit (folder/git/<owner>/<repo>), a
// listed one pulled by digest (folder/pulled/<owner>/<repo>) by pull(listPath, intoFolder), which
// runs `ammon pull`. clone(repo, sha, dir) stands in for git in a test. Returns Ammon's --with
// arguments. A use with no C yet fails, naming what to do.
export async function placeUses(uses, {folder, token, clone, pull, base = server()}) {
  const args = [], listed = uses.filter(use => use.from === 'list');
  if (!clone) {
    if (!token) throw new Error("a component's uses are fetched with the job's read token (actions/forgejo-token): PRIVATE_GIT_TOKEN");
    const access = gitAccess(token, base);
    clone = (repos, root) => cloneAt(repos, root, access);
  }
  const cloned = uses.filter(use => use.from !== 'list');
  if (cloned.length) await clone(cloned.map(({repo, sha}) => ({repo, sha})), path.join(folder, 'git'));
  const where = new Map(cloned.map(use => [use.repo, path.join(folder, 'git', ...use.repo.split('/'))]));
  if (listed.length) {
    const into = path.join(folder, 'pulled'), list = path.join(folder, 'uses.list');
    fs.mkdirSync(folder, {recursive: true});
    fs.writeFileSync(list, listed.map(use => `${use.repo} ${use.version} ${use.digest}\n`).join(''));
    await pull(list, into);
    for (const use of listed) where.set(use.repo, path.join(into, ...use.repo.split('/')));
  }
  const missing = [];
  for (const use of uses) {
    const dir = where.get(use.repo);
    if (!hasC(dir)) missing.push(use);
    args.push('--with', `${use.repo}=${dir}`);
  }
  if (missing.length) throw new Error(missing.map(use => use.from === 'main'
    ? `${use.repo}'s main (${use.sha.slice(0, 12)}) has no C yet (no include/ or src/*.c). Link its C port's pull request to this one (pull-request edit <this PR> --depends-on <that PR>), or build this once that has landed.`
    : `${use.repo} ${use.from === 'list' ? use.version : `at ${use.sha.slice(0, 12)}`} has no C (no include/ or src/*.c)`).join('\n'));
  return args;
}

// The uses Ammon saw against the ones named: a component Ammon's report says the built component
// read a header from that its uses file doesn't name fails (it reached it only through another
// use); a named use it never read is said, not failed. components are readReport's.
export function checkUses(name, declared, components) {
  const own = components.find(component => component.name.toLowerCase() === name.toLowerCase());
  if (!own) return {unnamed: [], unread: [], seen: false};
  const named = new Set(declared.map(use => use.toLowerCase())), read = new Set(own.uses.map(use => use.toLowerCase()));
  return {seen: true, unnamed: own.uses.filter(use => !named.has(use.toLowerCase())).sort(), unread: declared.filter(use => !read.has(use.toLowerCase())).sort()};
}
