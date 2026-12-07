// A world's root's release, built once in its world batch (PIPT-114; kb
// world-release-built-once-by-prebuild). anvil (merge-queue) builds a world batch once, in the
// root's tree, as a run of default/group.yml on the root's batch commit, which is the very commit
// the batch lands; the group input names that commit and the tag it takes (release, MQ-36). So
// the run also builds the root's release there, with the release suite's own build.mjs and the
// root's settings, stamped with that tag, and keeps each part's files as an artifact. The root's
// release, which the landing's push starts, publishes those files rather than building again, as a
// member's release publishes the image its batch built (cluster-service/world-image.mjs, PIPT-110).
// Before this the batch built no release, and ordos's release built ordos for 33 minutes after
// every batch (ordos run 171, world batch 20).
//
// world-release.mjs plan    (from default/group.mjs plan) the release job's matrix, one part a
//                           job, and one CI_WORLD_RELEASE_V1 line in the plan job's log
// world-release.mjs build   one part's build, in the job's checkout of the batch commit
//
// The root's lock names each member the batch changes at its batch commit, which anvil stages at
// refs/anvil/world/<n>, on no branch. cargo fetches a git dependency's branches and tags, never a
// commit by its id (outside GitHub), so it can't reach those commits on Forgejo (ORD-48, the
// reason the batch's images are off). The build reaches each one through git's insteadOf, as the
// prebuild reaches a planned crate (release/group.mjs cargoRoutes): a repository of the job's own
// whose main is the batch commit, its objects borrowed from a mirror kept on the runner, so only
// what is new is fetched. The build's Cargo.lock is the commit's own, unchanged, so the build is
// the release's.
//
// The release trusts the build as findAnvil trusts a prebuild (prior-build.mjs): a run of
// default/group.yml in the root that merge-queue dispatched, whose plan job (which runs no
// repository's code) attests this repository, this exact commit and tag, this build's
// fingerprint and these parts for the batch the commit's Anvil-World trailer names, whose release
// jobs all passed, and which keeps every part's files.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {kept, output, suites} from '../lib.mjs';
import {fetchAccess, libraries, kindOf, parseGroup} from '../go/group.mjs';
import {addGitConfig} from '../rust/environment.mjs';
import {checkoutSources, cargoRoutes, memberRelease, oneLine, sourceRepo, spawnWith} from './group.mjs';
import {prebuiltName, worldReleaseMarker} from './prior-build.mjs';
import {reportMeasure, startMeasure, timed} from '../rust/measure.mjs';
// The release's lookup of this build, which lives with the release's other lookups.
export {findWorldRelease} from './prior-build.mjs';

export const marker = worldReleaseMarker;
// A part's files, named as a prebuild's: what prior-build.mjs download reads by.
export const artifactName = prebuiltName;
// A part that built nothing because the batch changed nothing it reads keeps, in its files' place,
// world-unchanged.json under this name (rust/build.mjs, rust/world-sources.mjs; ORD-127): anvil,
// finding every part's, lands the batch without tagging the root, so no release is made.
export const unchangedName = (repo, part) => `world-unchanged-${repo.replace('/', '.')}-${part}`;
export const unchangedFile = 'world-unchanged.json';
// The release's own build job's name (release/ci.yml), which the build runs as. Its kept build
// folder is the one every release-style build of the repository shares (rust/build.mjs, PIPT-121),
// so the batch's build is as warm as the release's and its pull request's check were.
export const cacheJob = 'build';

// ---- the plan ----

// The release job's matrix: the root's release parts, each a job on its runner ('' for none), and
// the attestation line, naming the batch (the run's pr input), the root, its commit and tag, the
// build's fingerprint (and its inputs' digests) and the parts. Run in the plan job's checkout, the
// batch commit. read is release/group.mjs memberRelease: why the root's release doesn't build here
// (a module, an external part, a toolchain the job doesn't set up), or its parts and fingerprint.
export function planRelease(group, pr, {read = memberRelease, log = console.log} = {}) {
  if (!group.release) return {matrix: ''};
  const {repo, sha, tag} = group.release, member = group.members.find(entry => entry.repo === repo);
  if (!member) { log(`${repo} is no member of the group, so its release builds after landing`); return {matrix: ''}; }
  let release;
  try { release = read({repo, commit: sha, tag, topics: member.topics}); }
  catch (error) { release = {skip: `its release can't be read: ${error.message}`}; }
  if (release.skip) { log(`${repo}: its release builds after landing: ${oneLine(release.skip)}`); return {matrix: ''}; }
  log(marker + JSON.stringify({batch: Number(pr), root: group.repo, repo, commit: sha, tag, fingerprint: release.fingerprint, parts: release.parts.map(part => part.id), inputs: release.inputs}));
  return {matrix: JSON.stringify({include: release.parts}), tag};
}

// ---- the build ----

// The batch commits the root's lock takes: each changed member's (a library of the group in
// another repository) that a Cargo.lock of the checkout names at that commit.
export function batchCommits(group, sources) {
  const named = new Set(sources.map(source => `${sourceRepo(source.url)}@${source.commit}`));
  const found = new Map();
  for (const library of libraries(group)) {
    if (kindOf(library) !== 'cargo' || library.repo === group.repo) continue;
    if (named.has(`${library.repo.toLowerCase()}@${library.sha}`)) found.set(library.repo.toLowerCase(), {repo: library.repo, sha: library.sha});
  }
  return [...found.values()];
}

// Where the runner keeps a member's mirror, and where the job holds its batch commit.
export const mirrorDir = repo => kept(`world-git/${repo.toLowerCase().replace('/', '.')}.git`);
export const heldDir = (scratch, repo) => path.join(scratch, 'world-git', `${repo.toLowerCase().replace('/', '.')}.git`);

const git = (args, options = {}) => spawnWith('git', args, {...options, name: `git ${args.find(arg => !arg.startsWith('-') && !arg.includes('=')) ?? ''}`});

// The batch commit of repo in a bare repository of the job's own at dir, as its main and HEAD,
// which is what cargo's fetch of a branchless dependency asks for. Its objects come from the
// runner's mirror of repo (alternates), into which only what the mirror lacks is fetched, kept by
// a ref of its own so the next fetch's negotiation names it. Another job fetching into the mirror
// at the same time can hold the ref's lock: the commit being there is what counts.
export async function holdCommit({repo, sha}, dir, {url, env, mirror = mirrorDir(repo), log = console.log}) {
  const started = Date.now();
  if (!fs.existsSync(path.join(mirror, 'HEAD'))) await git(['init', '-q', '--bare', mirror], {env});
  await git(['-C', mirror, 'config', 'gc.auto', '0'], {env});
  try { await git(['-C', mirror, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', url, `+${sha}:refs/world/${sha}`], {env}); }
  catch (error) {
    try { await git(['-C', mirror, 'cat-file', '-e', `${sha}^{commit}`], {env}); } catch { throw error; }
  }
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(path.dirname(dir), {recursive: true});
  await git(['init', '-q', '--bare', dir], {env});
  fs.writeFileSync(path.join(dir, 'objects', 'info', 'alternates'), `${path.resolve(mirror, 'objects').replace(/\\/g, '/')}\n`);
  await git(['-C', dir, 'update-ref', 'refs/heads/main', sha], {env});
  await git(['-C', dir, 'symbolic-ref', 'HEAD', 'refs/heads/main'], {env});
  log(`${repo}: holds its batch commit ${sha.slice(0, 12)} for cargo (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  return dir;
}

// Every batch commit the checkout's locks take, held for cargo, four at a time, and the git
// settings that send cargo's fetch of each to its held repository.
export async function holdAll(group, {root = '.', scratch, url, env, limit = 4, log = console.log} = {}) {
  const sources = checkoutSources(root), wanted = batchCommits(group, sources), queue = [...wanted], failures = [], held = new Map();
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try { held.set(next.repo.toLowerCase(), await holdCommit(next, heldDir(scratch, next.repo), {url: url(next.repo), env, log})); }
      catch (error) { failures.push(`${next.repo}: ${error.message}`); }
    }
  };
  await Promise.all(Array.from({length: limit}, work));
  if (failures.length) throw new Error(`couldn't hold every batch commit the build takes:\n${failures.join('\n')}`);
  return held.size ? cargoRoutes(sources, held) : [];
}

// The build's environment: the job's, with cargo's git fetches through the git command line
// (which reads insteadOf), the routes, the release build job's name for its build folder, and the
// root's topics (CI_TOPICS, which config reads): the group's, the ones the plan fingerprinted, as
// the prebuild gives a member its plan's (release/group.mjs). The release's own build job has them
// from its suite step, which reads them from Forgejo; this job's reads none (world batch 27 failed
// without them).
export function buildEnvironment(env, routes, topics) {
  if (!Array.isArray(topics)) throw new Error('the build needs the root\'s topics, from the group');
  return {...env, GITHUB_JOB: cacheJob, CI_TOPICS: JSON.stringify(topics), ...(routes.length ? {CARGO_NET_GIT_FETCH_WITH_CLI: 'true', ...addGitConfig(env, routes)} : {})};
}

export function runBuild(env, cwd = '.') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(suites, 'release', 'build.mjs')], {cwd, env, stdio: 'inherit'});
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`build.mjs exited ${code}`)));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command] = process.argv.slice(2);
  const group = parseGroup(process.env.GROUP ?? '');
  if (command === 'build') {
    if (!group.release) throw new Error('the group names no release to build');
    // The build is measured (rust/measure.mjs, ORD-126): its phases and crates, the machine, and
    // what it compiled against what the batch changed (the plan's world output, WORLD).
    const {parseWorld, worldCost} = await import('../rust/world.mjs');
    let world = null;
    try { world = parseWorld(process.env.WORLD); } catch (error) { console.log(`The build isn't measured: ${error.message}`); }
    const measuring = world ? startMeasure('release') : null;
    try {
      const access = fetchAccess();
      const routes = await timed('fetch', 'batch commits', () => holdAll(group, {scratch: process.env.RUNNER_TEMP || path.resolve('_group'), url: access.url, env: access.env}));
      await runBuild(buildEnvironment(process.env, routes, group.members.find(member => member.repo === group.release.repo)?.topics));
      // A part that found nothing compiled changed built nothing, and keeps its verdict (ORD-127).
      const unchanged = fs.existsSync(path.join('dist', unchangedFile));
      output('artifact', (unchanged ? unchangedName : artifactName)(group.release.repo, process.env.RELEASE_PART));
    } finally {
      if (measuring) await reportMeasure({job: 'release', ...measuring, cost: units => worldCost(group, world, units)});
    }
  } else throw new Error('world-release.mjs build');
}
