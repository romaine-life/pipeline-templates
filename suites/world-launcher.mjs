// A world build lays its launcher's tree over the root's Cargo.lock (PIPT-125). Nelson,
// 2026-12-06 (kb world-root-holds-no-code): the world's root (ordos/ordos) holds only the world's
// Cargo.lock, which anvil writes; the launcher (ordos/launcher) holds the world's executable and
// everything its build reads (Cargo.toml, build.rs, at-app.toml, rust-toolchain.toml,
// .cargo/config.toml, go.mod, res/, release/) and commits no Cargo.lock. A job of a world build
// checks the root out, then this lays the launcher's files, at the commit the batch builds, into
// that checkout beside its lock; every step after reads the tree as it read the root's before, the
// build is the launcher's under --locked, and the release and kept build folders stay the root's.
//
// Which launcher: the group input's `launcher: {repo, sha}` (a world batch's run, from anvil), else
// the checkout commit's trailer `World-Launcher: <owner>/<repo>@<commit>` (the root's own runs,
// such as its release on push, where anvil writes it on each commit it makes). Neither: not a
// launcher's world, and nothing changes.
//
// node world-launcher.mjs find   output repo and sha ('' for none)
// node world-launcher.mjs lay    lay that launcher in, with the job's read token (TOKEN)
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {output} from './lib.mjs';

const trailer = /^World-Launcher:\s*([\w.-]+\/[\w.-]+)@([0-9a-f]{40}|[0-9a-f]{64})\s*$/m;

// The launcher to lay in, or null: from the group (its JSON, as the job has it) first, then the
// commit message's trailer.
export function launcherOf({group = '', message = ''} = {}) {
  if (group) {
    let parsed;
    try { parsed = JSON.parse(group); } catch { parsed = null; }
    if (parsed?.launcher) return {repo: parsed.launcher.repo, sha: parsed.launcher.sha, from: 'the group'};
  }
  const match = message.match(trailer);
  return match ? {repo: match[1], sha: match[2], from: 'the commit\'s World-Launcher trailer'} : null;
}

const git = (args, options = {}) => {
  const result = spawnSync('git', args, {encoding: 'utf8', ...options});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args[0] === '-C' ? args[2] : args[0]} failed: ${(result.stderr || '').trim()}`);
  return result.stdout;
};

// Lays the launcher's tree at its commit into dir (the root's checkout): its files are written
// there, the root's Cargo.lock kept. A launcher that commits a Cargo.lock is refused: the lock is
// the root's. store is a scratch git directory; url(repo) and env reach Forgejo.
export function lay({repo, sha}, dir, {store, url, env = process.env, log = console.log}) {
  if (!fs.existsSync(path.join(dir, 'Cargo.lock'))) throw new Error(`the root's checkout ${dir} has no Cargo.lock to build the launcher with`);
  fs.rmSync(store, {recursive: true, force: true});
  fs.mkdirSync(store, {recursive: true});
  git(['init', '-q', '--bare', store], {env});
  git(['--git-dir', store, 'fetch', '-q', '--depth', '1', '--no-tags', url(repo), sha], {env});
  const files = git(['--git-dir', store, 'ls-tree', '-r', '--name-only', 'FETCH_HEAD'], {env}).split('\n').filter(Boolean);
  if (files.includes('Cargo.lock')) throw new Error(`${repo} at ${sha.slice(0, 12)} commits a Cargo.lock; the world's lock is the root's alone`);
  if (!files.includes('Cargo.toml')) throw new Error(`${repo} at ${sha.slice(0, 12)} has no Cargo.toml at its root`);
  git(['--git-dir', store, '--work-tree', dir, 'checkout', '-q', '-f', 'FETCH_HEAD', '--', '.'], {env});
  // The checkout's own index doesn't know these files; they are the build's, not a change to it.
  log(`laid ${repo} at ${sha.slice(0, 12)} into ${dir}: ${files.length} files, beside its Cargo.lock`);
  return files;
}

// Where the job keeps the laid launcher's commit: the scratch git directory lay fetched it into.
export const launcherStore = (env = process.env) => path.join(env.RUNNER_TEMP || path.resolve('_group'), 'world-launcher.git');

// A file as the laid launcher's commit has it (the tree in the checkout is the build's, which steps
// may have changed since, as a patch added to .cargo/config.toml); null when no launcher was laid
// in or it has no such file.
export function launcherFile(file, store = launcherStore()) {
  if (!fs.existsSync(store)) return null;
  const result = spawnSync('git', ['--git-dir', store, 'show', `FETCH_HEAD:${file}`], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
  return result.status === 0 ? result.stdout : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command] = process.argv.slice(2);
  const message = spawnSync('git', ['log', '-1', '--format=%B'], {encoding: 'utf8'}).stdout || '';
  const launcher = launcherOf({group: process.env.GROUP || '', message});
  if (command === 'find') {
    if (launcher) console.log(`This build's launcher is ${launcher.repo} at ${launcher.sha.slice(0, 12)}, from ${launcher.from}`);
    output('repo', launcher?.repo || '');
    output('sha', launcher?.sha || '');
  } else if (command === 'lay') {
    if (!launcher) { console.log('No launcher to lay in: the checkout is the whole tree'); process.exit(0); }
    const {fetchAccess} = await import('./go/group.mjs');
    const access = fetchAccess();
    lay(launcher, process.cwd(), {store: launcherStore(), url: access.url, env: access.env});
  } else throw new Error('world-launcher.mjs find | lay');
}
