// A release delivered to the home PCs through home-sync (the home-sync topic, AHT-183):
// publish its complete draft, then start each PC's home-sync run and wait for each result.
// The release is complete only when every PC has taken it. A PC's forced command is its
// home-sync run (at-home-tools' home-sync --task-run): it prints the run's progress and its
// exit code is that PC's result. A PC that doesn't answer fails the release, unless
// home-sync/checked-out.json lists it as away; a checked-out PC that answers still takes the
// release. The treadmill, asleep, is woken and tried again until it answers.
//
// Each PC is told when the release asked ("since <time>", now, after the draft is
// published): a run there that started later already has the release, so the PC reports
// that run (the one the treadmill's wake starts) rather than a second.
//
// The release suite's pcs job runs this from the pipeline-templates commit its scope job
// checked out, and home-sync.yml's pcs job runs it for its other callers (PIPT-69). The
// forced-command keys are the cluster runner's, mounted into every job's container there
// (forgejo-runner's runner-config.yml).
import {spawn as spawnProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {machines, publishDraft} from './deliver.mjs';

export const keys = '/certs/client/home-sync';
const wakeTries = 12, wakeGap = 15000;

// Every PC's delivery; the failures, each said once, are returned (none: every PC is done).
export async function deliverHomeSync({server, pcs = machines, key = `${keys}/id_ed25519`, hosts = `${keys}/known_hosts`,
  spawn = spawnProcess, fetch = globalThis.fetch, pause = sleep, log = console.log}) {
  const since = `since ${new Date().toISOString()}`;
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
        log(`${pc.name}: checked out and not reachable, so it takes the release when it next runs home-sync`);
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
  // that takes effect at once, for a release already running too.
  const response = await fetch(`${server}/romaine-life/pipeline-templates/raw/branch/main/home-sync/checked-out.json`, {signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw new Error(`checked-out PCs: HTTP ${response.status}`);
  const away = await response.json();
  for (const name of away) if (!pcs.some(pc => pc.name === name)) throw new Error(`checked-out.json names ${name}, which isn't a home PC`);
  const results = await Promise.allSettled(pcs.map(pc => deliver(pc, away)));
  return [...new Set(results.filter(result => result.status === 'rejected').map(result => result.reason.message))];
}

// RELEASE_REPOSITORY is the repository whose draft this is when it isn't the run's own
// (home-sync.yml's draft-recovery dispatch); TAG empty starts the PCs without a release (a
// configuration merge, or the trigger-only smoke test).
export async function main(env = process.env) {
  const server = env.GITHUB_SERVER_URL, repository = env.RELEASE_REPOSITORY || env.GITHUB_REPOSITORY;
  if (env.TAG) await publishDraft({api: `${server}/api/v1/repos/${repository}`, tag: env.TAG, token: env.TOKEN});
  const failures = await deliverHomeSync({server});
  for (const message of failures) console.error(message);
  if (failures.length) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main().catch(error => { console.error(error.message); process.exitCode = 1; });
