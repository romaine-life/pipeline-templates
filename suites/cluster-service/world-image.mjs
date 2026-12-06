// A world member's cluster image, built once in its world batch (PIPT-110; kb
// no-pointless-ci-world-batch, world-components-no-version-pins). anvil (merge-queue) lands a world
// batch as one event and builds it once, in the root's tree (default/group.yml); a member's pull
// request builds no image of its own (inputs.mjs). So the batch's run also builds the image of each
// member it lands that carries cluster-image: the member at the commit the batch lands, with the
// root's Cargo.lock in place of its own, since the root's lock is the world's list of what it is
// built from and the combination the batch tests, and stamped with that commit and the tag the
// batch gives it. The run keeps the image as an artifact, and the member's release, which the
// landing's push starts, publishes those bytes rather than building (image.mjs).
//
// world-image.mjs plan              (from default/group.mjs plan) the images job's matrix, and one
//                                   CI_WORLD_IMAGE_V1 line for each image in the plan job's log
// world-image.mjs prepare           clone the member (IMAGE) at its batch commit and put the root's
//                                   Cargo.lock in place, refitted to the member's workspace
// world-image.mjs build             start its test services, build and self-test its image, and
//                                   keep it in the member's .ci-image for the run's artifact
//
// The release trusts the image as findAnvil trusts a prebuild (release/prior-build.mjs): a run of
// default/group.yml in the root that merge-queue dispatched, whose plan job (which runs no
// repository's code) attests this repository, this exact commit and this tag for the batch the
// commit's Anvil-World trailer names, and which keeps this repository's image. The commit is the
// one the batch lands, so the image stamps it, as no pull request's image can (prior-image.mjs
// stampsCommit).
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import TOML from '@iarna/toml';
import {output} from '../lib.mjs';
import {config} from '../config.mjs';
import {cloneRepositories, fetchAccess, parseGroup, workspaceDir} from '../go/group.mjs';
import {artifactName, marker} from './world-batch.mjs';
export {artifactName, batchOf, findWorldImage, marker} from './world-batch.mjs';
// Where a member is cloned in the image job: where the group jobs clone every repository.
export const memberDir = (repo, root = '.') => path.join(root, workspaceDir, ...repo.split('/'));

// The images the run builds: the group's images entries whose topics build a cluster image.
export function planImages(group) {
  return (group.images || []).filter(image => config(image.repo, image.topics, {files: [], read: () => null}).cluster?.image);
}

// The plan job's outputs and log lines: the image job's matrix ('' for none) and one attestation
// for each image, naming the batch (the run's pr input), the root and its commit, and the
// member, its commit and its tag.
export function planOutputs(group, pr, log = console.log) {
  const images = planImages(group);
  for (const image of images) log(marker + JSON.stringify({batch: Number(pr), root: group.repo, rootSha: group.sha, repo: image.repo, commit: image.sha, tag: image.tag}));
  return {images: images.length ? JSON.stringify({include: images.map(image => ({repo: image.repo, artifact: artifactName(image.repo)}))}) : ''};
}

function imageEntry(group, repo) {
  const image = planImages(group).find(entry => entry.repo === repo);
  if (!image) throw new Error(`IMAGE ${JSON.stringify(repo)} is no image this group builds`);
  return image;
}

// The packages of a Cargo.lock, as name@version (source), for saying what the root's lock
// changed in the member's.
export function lockPackages(text) {
  const parsed = TOML.parse(text);
  return new Map((parsed.package || []).map(pkg => [`${pkg.name} ${(pkg.source || 'path').split('#')[0]}`, pkg.version + (pkg.source?.includes('#') ? `#${pkg.source.split('#')[1].slice(0, 12)}` : '')]));
}
export function lockChanges(before, after) {
  const was = lockPackages(before), now = lockPackages(after), lines = [];
  for (const [key, version] of now) if (was.get(key) !== version) lines.push(`${key.split(' ')[0]} ${was.get(key) ?? '(new)'} -> ${version}`);
  for (const [key, version] of was) if (!now.has(key)) lines.push(`${key.split(' ')[0]} ${version} -> (gone)`);
  return lines.sort();
}

// The member at its batch commit, with the root's Cargo.lock (the job's checkout) refitted to
// its workspace: cargo keeps every version the root's lock names that the member uses, adds what
// only the member uses and drops the rest, so the image's `cargo build --locked` builds what the
// batch tested. A member with no Cargo.lock of its own keeps its build as it is.
export async function prepare(group, repo, {root = '.', env = process.env, cargo = cargoMetadata, log = console.log} = {}) {
  const image = imageEntry(group, repo), access = fetchAccess(env);
  await cloneRepositories([{repo, sha: image.sha}], {root, url: access.url, env: access.env});
  const dir = memberDir(repo, root), own = path.join(dir, 'Cargo.lock'), rootLock = path.join(root, 'Cargo.lock');
  if (!fs.existsSync(own)) log(`${repo} keeps no Cargo.lock: its image builds as its own Dockerfile says`);
  else if (!fs.existsSync(rootLock)) throw new Error(`${group.repo} keeps no Cargo.lock at ${group.sha.slice(0, 12)}, the world's list its members' images build from`);
  else {
    const before = fs.readFileSync(own, 'utf8');
    fs.copyFileSync(rootLock, own);
    cargo(dir, env);
    const changes = lockChanges(before, fs.readFileSync(own, 'utf8'));
    log(changes.length ? `${repo}'s image builds with ${group.repo}'s lock, which differs from its own in ${changes.length} package(s):\n  ${changes.join('\n  ')}` : `${repo}'s own lock already matches ${group.repo}'s`);
  }
  return {dir, image};
}
// Refits the lock in dir to its workspace, fetching what it names with the job's read token.
function cargoMetadata(dir, env) {
  const server = (env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');
  const basic = Buffer.from(`x-access-token:${env.TOKEN}`).toString('base64');
  const count = Number(env.GIT_CONFIG_COUNT || 0);
  const result = spawnSync('cargo', ['metadata', '--format-version', '1'], {cwd: dir, stdio: ['ignore', 'ignore', 'inherit'],
    env: {...env, CARGO_NET_GIT_FETCH_WITH_CLI: 'true', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(count + 1),
      [`GIT_CONFIG_KEY_${count}`]: `http.${server}/.extraheader`, [`GIT_CONFIG_VALUE_${count}`]: `Authorization: Basic ${basic}`}});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo metadata in ${dir} exited ${result.status}: the root's lock doesn't fit the member's workspace`);
}

// The member's image built, self-tested with its test services, and kept: the job runs as the
// member's own check would, in its clone, as its repository, at its commit and tag.
export async function build(group, repo, {root = '.', env = process.env} = {}) {
  const image = imageEntry(group, repo), dir = memberDir(repo, root);
  Object.assign(env, {CI_REPOSITORY: repo, GITHUB_REPOSITORY: repo, CI_TOPICS: JSON.stringify(image.topics), GITHUB_SHA: image.sha, VERSION: image.tag});
  process.chdir(dir);
  const cfg = config();
  const {startServices, stopServices} = await import('../services.mjs');
  const services = Object.keys(cfg.service || {}).length > 0;
  // The services' addresses, which the self-test reads, as a later step would have them.
  if (services) Object.assign(env, await startServices());
  try {
    const {imageOperation} = await import('./image.mjs');
    await imageOperation(cfg.cluster || {}, 'check', undefined, {keep: true});
  } finally {
    if (services) stopServices();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command] = process.argv.slice(2);
  const group = parseGroup(process.env.GROUP ?? '');
  if (command === 'prepare') {
    const {dir} = await prepare(group, process.env.IMAGE);
    output('dir', dir.split(path.sep).join('/'));
  } else if (command === 'build') await build(group, process.env.IMAGE);
  else throw new Error('world-image.mjs prepare|build');
}
