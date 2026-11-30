// Each home PC's home-sync run after a configuration merge (home-sync.yml's pcs job): start
// it and wait for each result. A PC's forced command is its home-sync run (at-home-tools'
// home-sync --task-run): it prints the run's progress and its exit code is that PC's result.
// A PC that doesn't answer fails the job, unless home-sync/checked-out.json lists it as away;
// a checked-out PC that answers still runs. The treadmill, asleep, is woken and tried again
// until it answers. Releases don't come through here: at-update installs each app from its
// own release (the release suite's deliver job, AHT-231).
//
// Each PC is told when the merge asked ("since <time>"): a run there that started later
// already has the change, so the PC reports that run (the one the treadmill's wake starts)
// rather than a second.
//
// A merge that changed only the repository's Claude config asks each PC for the Claude config
// run alone ("claude since <time>", at-home-tools' home-sync claude, AHT-231): see runMode.
// Anything else is a full run, and a PC's home-sync that doesn't know the word runs in full.
//
// The forced-command keys are the cluster runner's, mounted into every job's container there
// (forgejo-runner's runner-config.yml).
import {spawn as spawnProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {machines} from './deliver.mjs';
import {api, capture, request} from '../lib.mjs';
import {matches} from '../input-patterns.mjs';

export const keys = '/certs/client/home-sync';
const wakeTries = 12, wakeGap = 15000;
// Pages of the repository's runs read for the last delivered push, newest first.
const runPages = 4, runPage = 50;

// The run each PC is asked for: 'claude' when every file changed since the last delivered
// push is under folder (the caller's claude-folder input), else '' for a full run. The last
// delivered push is this workflow's newest earlier push run that succeeded, not the push's own
// before: Forgejo cancels a run still waiting behind its group when a newer one queues
// (nelsong6/forgejo's 0008 patch), and a failed run may have left a PC without its change, so
// either's files are in the range. No folder (a dispatch), no such run, or a file outside the
// folder is a full run.
export async function runMode({folder, sha, runId, get, diff, log = console.log}) {
  if (!folder) return '';
  const prefix = folder.endsWith('/') ? folder : `${folder}/`;
  const runs = [];
  for (let page = 1; page <= runPages; page++) {
    const batch = (await get(`actions/runs?limit=${runPage}&page=${page}`))?.workflow_runs ?? [];
    runs.push(...batch);
    if (batch.length < runPage) break;
  }
  const own = runs.find(run => String(run.id) === String(runId));
  if (!own || own.event !== 'push') {
    log(`full run: this run (${runId}) isn't among the repository's recent push runs`);
    return '';
  }
  const base = runs.filter(run => run.id < own.id && run.workflow_id === own.workflow_id && run.event === 'push' && run.status === 'success')
    .sort((a, b) => b.id - a.id)[0];
  if (!base) {
    log(`full run: no earlier push run of ${own.workflow_id} succeeded`);
    return '';
  }
  const files = diff(base.commit_sha, sha);
  const outside = files.filter(file => !file.startsWith(prefix));
  if (!files.length || outside.length) {
    log(`full run: ${files.length ? `${outside.length} file(s) changed outside ${prefix}, first ${outside[0]}` : 'no file changed'} since ${base.commit_sha.slice(0, 12)}, the last delivered push`);
    return '';
  }
  log(`Claude config run: all ${files.length} file(s) changed since ${base.commit_sha.slice(0, 12)}, the last delivered push, are under ${prefix}`);
  return 'claude';
}

// A push's run for a repository with the home-sync-push topic (default/ci.yml, PIPT-85): 'none' when
// no file the PCs take changed since the last delivered push, 'claude' when every one is under
// the repository's Claude config folder, else 'full'. The files the PCs take are every file, or
// those the repository's ci/home-sync.json names (`{"paths": [...]}`, globs, a leading ! taking
// files out again: at's menus, never a work machine's tree). The Claude folder is claude/, else
// setup/claude/, whichever the repository has. The last delivered push is found as runMode finds
// it; with none, every file counts.
export const homeSyncFile = 'ci/home-sync.json';
export function homeSyncPaths(text) {
  if (text === null || text === undefined) return null;
  const value = JSON.parse(text);
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => key !== 'paths')) throw new Error(`${homeSyncFile} holds paths alone`);
  if (!Array.isArray(value.paths) || !value.paths.length || value.paths.some(p => typeof p !== 'string' || !p.replace(/^!/, ''))) throw new Error(`${homeSyncFile}: paths is a list of globs`);
  return value.paths;
}
export const takes = (file, paths) => !paths || paths.reduce((taken, glob) => glob.startsWith('!') ? taken && !matches(file, glob.slice(1)) : taken || matches(file, glob), false);
export const claudeFolder = files => ['claude/', 'setup/claude/'].find(folder => files.some(file => file.startsWith(folder))) || '';
export async function pushMode({folder, paths, sha, runId, get, diff, log = console.log}) {
  const runs = [];
  for (let page = 1; page <= runPages; page++) {
    const batch = (await get(`actions/runs?limit=${runPage}&page=${page}`))?.workflow_runs ?? [];
    runs.push(...batch);
    if (batch.length < runPage) break;
  }
  const own = runs.find(run => String(run.id) === String(runId));
  const base = own && runs.filter(run => run.id < own.id && run.workflow_id === own.workflow_id && run.event === 'push' && run.status === 'success').sort((a, b) => b.id - a.id)[0];
  if (!base) {
    log(`full run: no earlier push run of ${own?.workflow_id ?? 'this workflow'} succeeded`);
    return 'full';
  }
  const files = diff(base.commit_sha, sha).filter(file => takes(file, paths));
  if (!files.length) {
    log(`no run: no file the PCs take changed since ${base.commit_sha.slice(0, 12)}, the last delivered push`);
    return 'none';
  }
  const outside = folder ? files.filter(file => !file.startsWith(folder)) : files;
  if (outside.length) {
    log(`full run: ${outside.length} file(s) changed${folder ? ` outside ${folder}` : ''}, first ${outside[0]}, since ${base.commit_sha.slice(0, 12)}, the last delivered push`);
    return 'full';
  }
  log(`Claude config run: all ${files.length} file(s) changed since ${base.commit_sha.slice(0, 12)}, the last delivered push, are under ${folder}`);
  return 'claude';
}

// Every PC's delivery; the failures, each said once, are returned (none: every PC is done).
export async function deliverHomeSync({server, mode = '', pcs = machines, key = `${keys}/id_ed25519`, hosts = `${keys}/known_hosts`,
  spawn = spawnProcess, fetch = globalThis.fetch, pause = sleep, log = console.log}) {
  const since = `${mode ? `${mode} ` : ''}since ${new Date().toISOString()}`;
  function ssh(name, destination, command, alias) {
    return new Promise((resolve, reject) => {
      // sshd forces the one authorized command, which reads any command given as
      // SSH_ORIGINAL_COMMAND. Keepalives end the wait within a minute if a PC drops off mid-run.
      const child = spawn('ssh', ['-T', '-i', key, '-o', 'IdentitiesOnly=yes',
        '-o', 'BatchMode=yes', '-o', `UserKnownHostsFile=${hosts}`,
        '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
        '-o', 'ConnectionAttempts=1', '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=4', ...(alias ? ['-o', `HostKeyAlias=${alias}`] : []),
        destination, ...(command ? [command] : [])]);
      let output = '', partial = '';
      // One line per line a PC prints, under its name.
      const print = text => {
        output += text;
        const lines = (partial + text).split(/\r?\n/);
        partial = lines.pop();
        for (const line of lines) if (line.trim()) log(`${name}: ${line}`);
      };
      child.stdout.on('data', print);
      child.stderr.on('data', print);
      child.on('error', reject);
      child.on('close', code => {
        if (partial.trim()) log(`${name}: ${partial}`);
        if (code === 0) return resolve();
        const error = new Error(`${name}: SSH exit ${code}`);
        error.unreachable = code === 255 && /timed out|No route to host|Could not resolve hostname|Network is unreachable/.test(output);
        reject(error);
      });
    });
  }
  const install = pc => ssh(pc.name, `${pc.user}@${pc.host ?? pc.name}`, since, pc.host && pc.name);
  async function deliver(pc, away) {
    try {
      return await install(pc);
    } catch (error) {
      // A refused key or a failed run is a real failure; only silence is absence.
      if (!error.unreachable) throw error;
      if (away.includes(pc.name)) {
        log(`${pc.name}: checked out and not reachable, so it takes the change when it next runs home-sync`);
        return;
      }
      if (!pc.mac) throw new Error(`${pc.name}: not reachable, and it isn't checked out (home-sync/checked-out.json)`);
    }
    // Docker's bridge drops LAN broadcasts; the NAS key entry forces only
    // sudo /usr/syno/sbin/synonet --wake E8:FF:1E:D8:9B:FB eth0.
    await ssh(`${pc.name} wake ${pc.mac}`, 'Nelson@nas');
    log(`${pc.name}: asleep, so it was sent a wake packet`);
    for (let tries = 1; ; tries++) {
      await pause(wakeGap);
      try {
        return await install(pc);
      } catch (error) {
        if (!error.unreachable) throw error;
        if (tries === wakeTries) throw new Error(`${pc.name}: still not reachable ${wakeTries * wakeGap / 60000} minutes after its wake packet`);
      }
    }
  }
  fs.accessSync(key, fs.constants.R_OK);
  fs.accessSync(hosts, fs.constants.R_OK);
  // Which PCs are away is read from main, not the pinned commit: checking a PC out is a PR
  // that takes effect at once, for a run already going too.
  const response = await fetch(`${server}/romaine-life/pipeline-templates/raw/branch/main/home-sync/checked-out.json`, {signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw new Error(`checked-out PCs: HTTP ${response.status}`);
  const away = await response.json();
  for (const name of away) if (!pcs.some(pc => pc.name === name)) throw new Error(`checked-out.json names ${name}, which isn't a home PC`);
  const results = await Promise.allSettled(pcs.map(pc => deliver(pc, away)));
  return [...new Set(results.filter(result => result.status === 'rejected').map(result => result.reason.message))];
}

export async function main(env = process.env) {
  let mode = '';
  // The default suite's push run worked its mode out in its scope (pushMode): 'full' or 'claude'.
  if (env.HOME_SYNC_MODE) {
    if (!['full', 'claude'].includes(env.HOME_SYNC_MODE)) throw new Error(`HOME_SYNC_MODE is full or claude: ${env.HOME_SYNC_MODE}`);
    mode = env.HOME_SYNC_MODE === 'claude' ? 'claude' : '';
  } else try {
    mode = await runMode({folder: env.CLAUDE_FOLDER, sha: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID,
      get: part => request(`${api()}/${part}`),
      diff: (from, to) => capture('git', ['-C', env.REPO_DIR, 'diff', '--name-only', '-z', '--no-renames', from, to]).split('\0').filter(Boolean)});
  } catch (error) {
    console.log(`full run: the merge's changed files couldn't be read (${error.message})`);
  }
  const failures = await deliverHomeSync({server: env.GITHUB_SERVER_URL, mode});
  for (const message of failures) console.error(message);
  if (failures.length) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main().catch(error => { console.error(error.message); process.exitCode = 1; });
