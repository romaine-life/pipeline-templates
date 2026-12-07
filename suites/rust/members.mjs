// The group test's member clones, kept per warm copy (PIPT-135). A world batch's members are path
// packages, and cargo judges a path package fresh by two things a fresh clone in the job's own temp
// folder loses every run: its folder, which is part of its unit hash (on Windows the job's temp is
// `D:\agents\ci\work\<job hash>\tmp`, so ordos-roles at one commit was unit 10794aec in ix/ix run
// 406 and eac17b35 in run 420), and its files' times, which a new clone makes newer than every
// dep-info (Linux). So a warm batch still compiled every member's own crates, changed or not: run
// 420 compiled 79 of them in 16m51s on Linux and 167 in 13m15s on Windows, no crates.io crate
// among them.
//
// So the test builds the members from clones in a fixed folder of the copy it holds
// (cache.mjs memberClones): each repository moved to the batch's commit by git fetch and checkout,
// which writes only the files that differ, so an unchanged member keeps its folder and its files'
// times, and only the changed members and those depending on them compile. The folder is used only
// while the run holds the copy's claim, so two runs never share it, and an overflow copy (`.2`) has
// its own; it goes when its copy goes. A repository the batch doesn't name leaves it.
//
// The job's prepare step still clones into its temp folder (rust/group.mjs prepare, whose go output
// the job's setup-go reads before the copy is claimed); the test step, holding the copy, prepares
// again from the kept clones.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {cloneRepositories, workspaceDir} from '../go/group.mjs';
import {readTimes, restoreTimes} from './world-workspace.mjs';

// A git command's stdout; rejects with its stderr. safe.directory: the folder outlives the job, and
// a runner account change shouldn't make git refuse it.
export function git(args, {env = process.env, cwd} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'safe.directory=*', ...args], {cwd, env, stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', error = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { error += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(`git ${args[0] === '-C' ? args[2] : args[0]}: exit ${code}: ${error.trim().slice(0, 500)}`)));
  });
}

export const cloneDir = (root, repo) => path.join(root, workspaceDir, ...repo.split('/'));

// One kept clone moved to sha: the index refreshed first, so checkout's -f rewrites only files
// whose content differs (a file whose times alone changed, such as a manifest world-workspace.mjs
// put back, would otherwise be rewritten and look new to cargo); fetched only when HEAD isn't the
// commit already; then whatever the last run added (an untracked or ignored file) removed, so the
// tree is the commit's, as a fresh clone's is. Returns 'kept' or 'fetched'.
export async function syncClone(dir, {repo, sha}, {url, env = process.env, run = git} = {}) {
  const at = ['-C', dir];
  await run([...at, 'update-index', '-q', '--refresh'], {env}).catch(() => { /* a file that really differs: checkout -f puts it back */ });
  const head = await run([...at, 'rev-parse', 'HEAD'], {env}).catch(() => null);
  const fetched = head !== sha;
  if (fetched) await run([...at, 'fetch', '-q', '--depth', '1', '--no-tags', url(repo), sha], {env});
  await run([...at, '-c', 'advice.detachedHead=false', 'checkout', '-q', '-f', sha], {env});
  await run([...at, 'clean', '-q', '-ffdx'], {env});
  return fetched ? 'fetched' : 'kept';
}

// cloneRepositories' kept form: each {repo, sha} in root's folder for it, an existing clone moved
// to sha (syncClone), a missing one cloned. A clone that can't be moved is cloned again, and one that
// can't be fetched either is removed, never left at another commit; the failures are thrown together
// after the rest, as cloneRepositories throws them.
export async function syncRepositories(repos, {root, url, env = process.env, limit = 4, run = git, clone = cloneRepositories} = {}) {
  const queue = [...repos], fresh = [], failures = [];
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const dir = cloneDir(root, next.repo), started = Date.now();
      if (!fs.existsSync(path.join(dir, '.git'))) { fresh.push(next); continue; }
      try {
        const how = await syncClone(dir, next, {url, env, run});
        console.log(`kept ${next.repo} at ${next.sha.slice(0, 12)}${how === 'fetched' ? ', fetched' : ''} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      } catch (error) {
        console.log(`${next.repo}: its kept clone couldn't be moved to ${next.sha.slice(0, 12)} (${error.message}); cloning it again`);
        fresh.push(next);
      }
    }
  };
  await Promise.all(Array.from({length: limit}, work));
  if (fresh.length) {
    try { await clone(fresh, {root, url, env, limit}); }
    catch (error) {
      for (const {repo, sha} of fresh) {
        const dir = cloneDir(root, repo);
        const head = await run(['-C', dir, 'rev-parse', 'HEAD'], {env}).catch(() => null);
        if (head !== sha) fs.rmSync(dir, {recursive: true, force: true});
      }
      failures.push(error.message);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

// Everything in root's clone folder but the wanted repositories' clones: a member the world no
// longer takes, and whatever a run killed before its end left beside them (world-workspace.mjs's
// generated workspace, put back at each run's end). Returns what it removed, relative to root.
export function pruneClones(root, wanted) {
  const base = path.join(root, workspaceDir), key = name => process.platform === 'win32' ? name.toLowerCase() : name;
  const want = new Map();
  for (const repo of wanted) {
    const [owner, ...rest] = repo.split('/');
    if (!want.has(key(owner))) want.set(key(owner), new Set());
    want.get(key(owner)).add(key(rest.join('/')));
  }
  const removed = [], entries = dir => { try { return fs.readdirSync(dir, {withFileTypes: true}); } catch { return []; } };
  for (const entry of entries(base)) {
    const full = path.join(base, entry.name), names = entry.isDirectory() ? want.get(key(entry.name)) : null;
    if (!names) { fs.rmSync(full, {recursive: true, force: true}); removed.push(entry.name); continue; }
    for (const sub of entries(full)) {
      if (sub.isDirectory() && names.has(key(sub.name))) continue;
      fs.rmSync(path.join(full, sub.name), {recursive: true, force: true});
      removed.push(`${entry.name}/${sub.name}`);
    }
  }
  return removed;
}

// Runs prepareAll(fetch) with a fetch that keeps root's clones (syncRepositories), then prunes every
// repository it didn't fetch. A run cancelled before it put the members' manifests back left their
// times recorded (world-workspace.mjs timesFile): read first, since the prune removes the file, and
// given back after the checkout to each manifest it left as it was. Returns the repositories it
// fetched.
export async function keepClones(root, prepareAll) {
  const wanted = new Set(), times = readTimes(path.join(root, workspaceDir));
  const fetch = (repos, options) => { for (const {repo} of repos) wanted.add(repo); return syncRepositories(repos, {...options, root}); };
  const started = Date.now();
  await prepareAll(fetch);
  const removed = pruneClones(root, wanted);
  const restored = times.length ? restoreTimes(times) : 0;
  console.log(`member clones kept in ${root}: ${wanted.size} repositories (${((Date.now() - started) / 1000).toFixed(0)}s)${removed.length ? `; removed ${removed.join(', ')}` : ''}${times.length ? `; ${restored} of ${times.length} manifests a cancelled run left given their times back` : ''}`);
  return wanted;
}
