// Publishes this repository's tree at a main commit as the OCI artifact the runner fetches
// pipeline-templates' actions and workflows from (FRUN-5): `uses:
// romaine-life/pipeline-templates/actions/<x>@main` is the artifact's `main` tag, path
// `actions/<x>` inside it. Each push to main publishes the commit's tree tagged with the
// commit, then moves `main` to it unless `main` already holds a newer commit, so a run that
// finishes late never takes `main` back (publish-action.yml runs one at a time, so nothing
// moves the tag between the check and the move). Signs in with the job's own token for the
// integration pipeline-templates-action-publish; the artifact is read anonymously.
//
//   node suites/publish-action.mjs plan     what a push would publish, signed in to nothing
//   node suites/publish-action.mjs publish  publish it (a push or dispatch of main)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {capture, run} from './lib.mjs';
import {audiences, jobToken} from './forgejo-token.mjs';

// The oras CLI, copied out of its image, pinned by digest through Artifact Keeper.
export const orasImage = 'artifacts.home.romaine.life/ghcr/oras-project/oras:v1.4.0@sha256:5fabb4e523de1781443c227fca62782a51aeacd044413c07f54dc64935d7f013';
export const registry = 'forgejo.romaine.life';
export const repository = 'romaine-life/pipeline-templates';
export const artifact = `${registry}/${repository}/action`;
export const artifactType = 'application/vnd.romaine-life.action.v1';
export const source = `https://${registry}/${repository}`;
const revision = 'org.opencontainers.image.revision';

// Whether `main` moves to commit, given the commit `main` holds now (null when nothing is
// tagged main yet) and isAncestor(a, b), true when a is b or comes before it. It stays only
// when it already holds a later commit; a commit history doesn't know (a force push left it
// behind) is taken as older.
export function movesMain(commit, tagged, isAncestor) {
  if (!tagged || tagged === commit) return true;
  return !isAncestor(commit, tagged);
}

// git merge-base --is-ancestor: 0 yes, 1 no, anything else (a commit it doesn't have) no.
export function isAncestor(a, b, spawn = spawnSync) {
  const result = spawn('git', ['merge-base', '--is-ancestor', a, b], {stdio: 'ignore'});
  if (result.error) throw result.error;
  return result.status === 0;
}

// The commit an artifact tag holds (its revision annotation), or null when the tag doesn't
// exist. Any other failure stops the run.
export function taggedCommit(oras, tag, config, spawn = spawnSync) {
  const result = spawn(oras, ['manifest', 'fetch', ...config, `${artifact}:${tag}`], {encoding: 'utf8'});
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (/not found/i.test(result.stderr)) return null;
    throw new Error(`oras manifest fetch ${artifact}:${tag}: ${result.stderr.trim()}`);
  }
  const commit = JSON.parse(result.stdout).annotations?.[revision];
  if (!/^[0-9a-f]{40,64}$/.test(commit || '')) throw new Error(`${artifact}:${tag} has no ${revision} commit`);
  return commit;
}

// The oras binary, copied out of its pinned image into dir.
export function installOras(dir, exec = run, read = capture) {
  const container = read('docker', ['create', orasImage]);
  if (!/^[0-9a-f]{12,64}$/.test(container)) throw new Error(`docker create ${orasImage}: ${container}`);
  const oras = path.join(dir, 'oras');
  try { exec('docker', ['cp', `${container}:/bin/oras`, oras]); }
  finally { exec('docker', ['rm', '-f', container], {stdio: 'ignore'}); }
  exec(oras, ['version']);
  return oras;
}

// The commit's tree, without .git, in dir/action: the folder oras packs.
export function packTree(commit, dir, exec = run) {
  const tree = path.join(dir, 'action');
  fs.mkdirSync(tree);
  const tar = path.join(dir, 'tree.tar');
  exec('git', ['archive', '--format=tar', '-o', tar, commit]);
  // Relative paths: GNU tar reads a Windows drive's colon as a remote host.
  exec('tar', ['-xf', 'tree.tar', '-C', 'action'], {cwd: dir});
  fs.rmSync(tar);
  return tree;
}

// Reads a published reference back as the runner will: signed in to nothing (a registry
// config never written), unpacked, holding the files every workflow needs.
export const needed = ['actions/home-cache/action.yml', 'suites/default/ci.yml'];
export function readsAnonymously(oras, reference, dir, exec = run) {
  const out = fs.mkdtempSync(path.join(dir, 'pulled-'));
  exec(oras, ['pull', '--registry-config', path.join(dir, 'anonymous.json'), '-o', out, reference]);
  for (const file of needed) {
    if (!fs.existsSync(path.join(out, 'action', file))) throw new Error(`${reference}, read anonymously, has no action/${file}`);
  }
  console.log(`read ${reference} anonymously: action/${needed.join(' and action/')} are there`);
}

export async function main(mode, env = process.env, {exec = run, read = capture, spawn = spawnSync, token = jobToken} = {}) {
  if (mode !== 'plan' && mode !== 'publish') throw new Error('mode is plan or publish');
  const commit = env.GITHUB_SHA;
  if (!/^[0-9a-f]{40,64}$/.test(commit || '')) throw new Error(`GITHUB_SHA ${commit} is not a commit`);
  const dir = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'publish-action-'));
  try {
    const oras = installOras(dir, exec, read);
    const tree = packTree(commit, dir, exec);
    for (const file of needed) {
      if (!fs.existsSync(path.join(tree, file))) throw new Error(`the tree at ${commit} has no ${file}`);
    }
    // The run's own sign-in, never the runner's shared Docker config.
    const config = ['--registry-config', path.join(dir, 'auth.json')];
    // Main as it is now, so a commit pushed since the checkout counts as later.
    exec('git', ['fetch', '--quiet', 'origin', 'main']);
    const tagged = taggedCommit(oras, 'main', config, spawn);
    const moves = movesMain(commit, tagged, (a, b) => isAncestor(a, b, spawn));
    console.log(`main holds ${tagged || 'nothing yet'}; ${commit} ${moves ? 'takes main' : 'is older, so main stays'}`);
    if (mode === 'plan') {
      console.log(`would push ${artifact}:${commit}${moves ? ' and tag it main' : ''}`);
      if (tagged) readsAnonymously(oras, `${artifact}:main`, dir, exec);
      return {commit, tagged, moves};
    }
    exec(oras, ['login', ...config, registry, '--username', 'nelson', '--password-stdin'],
      {input: await token(audiences.actionPublish, env), stdio: ['pipe', 'inherit', 'inherit']});
    const pushed = JSON.parse(read(oras, ['push', ...config, `${artifact}:${commit}`,
      '--artifact-type', artifactType,
      '--annotation', `${revision}=${commit}`,
      '--annotation', `org.opencontainers.image.source=${source}`,
      '--format', 'json', 'action'], {cwd: dir}));
    if (!/^sha256:[0-9a-f]{64}$/.test(pushed.digest || '')) throw new Error(`oras push gave no digest: ${JSON.stringify(pushed)}`);
    console.log(`pushed ${artifact}:${commit} (${pushed.digest})`);
    if (moves) {
      exec(oras, ['tag', ...config, `${artifact}@${pushed.digest}`, 'main']);
      console.log(`tagged ${artifact}@${pushed.digest} main`);
    }
    readsAnonymously(oras, `${artifact}@${pushed.digest}`, dir, exec);
    return {commit, tagged, moves, digest: pushed.digest};
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
