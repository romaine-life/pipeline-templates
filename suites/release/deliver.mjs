// An app's release, delivered to the home PCs through at-update (AHT-231): publish its
// complete draft, then have at-update install it on every PC and wait for each result. The
// release is complete only when every PC has taken it (AHT-183). The login's one command on
// a PC is at-update --task-run, which reads the request below from SSH_ORIGINAL_COMMAND
// (at-update task/answer.go): it installs this repository's release, prints the run's
// progress, and its exit code is that PC's result. A PC that doesn't answer fails the
// release, unless home-sync/checked-out.json lists it as away; a checked-out PC that answers
// still takes the release. The treadmill, asleep, is woken and tried again until it answers,
// and a PC whose session the network drops mid-run is asked again the same way (PIPT-74).
//
// Each PC is told when the release asked ("since <time>", now, after the draft is
// published): a run there that started later and reached this release already answers it, so
// the PC reports that run (the one the treadmill's wake starts) rather than a second.
//
// No SSH key is stored anywhere. The job makes a key here and auth signs it a ten-minute
// certificate from this job's own Forgejo token (ordos/auth README, A release job's
// certificate): the job names a purpose, and auth fixes the certificate's principal and the
// one command a login with it runs. Forgejo gives that token to a job of the suite's own
// workflow, never to a called workflow's job, so this runs in the suite's deliver job.
import {spawn as spawnProcess} from 'node:child_process';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {requirePublish} from '../lib.mjs';
// release.mjs and protocol.mjs are loaded only by the batch's own steps (draftReadiness,
// publishBatch): they import packages, and home-sync.yml's pcs job imports this file (through
// home-sync.mjs, for machines) from a _ci checkout with no node_modules
// (tests/home-sync-imports.test.mjs).
import {waitingFetch} from '../../actions/waiting-fetch.js';

// machine/state.json's sshUser and wakeMac in shell-config-profile-home, the one inventory
// home-sync.mjs delivers to as well: update it when a PC changes. A PC with a `host` is reached at that
// address, its Tailscale one: the laptop, wherever it is, through the runner's tailnet node
// (nelsong6/forgejo, release-runner). Its host key is still checked under its name.
export const machines = [
  {name: 'nelsonpc', user: 'nelson'},
  {name: 'upstairspc', user: 'upstairspc'},
  {name: 'treadmill', user: 'nelsontreadmill', mac: 'E8:FF:1E:D8:9B:FB'},
  {name: 'nelsonlaptop', user: 'nelsonlaptopuser', host: '100.100.110.91'},
];
// at-update --task-run as a PC's own login; the treadmill's wake packet from the NAS.
const pcPurpose = 'at-update-release', wakePurpose = 'treadmill-wake';
export const auth = 'https://auth.romaine.life'; // # internet: auth runs in AKS, and only it signs the job's certificate
export const audience = 'https://auth.romaine.life/ssh-cert'; // # internet: the audience's name, which nothing fetches
// A certificate with less life left than this is replaced rather than used: a connection has
// to be accepted while it is still valid.
const spare = 60000;
// A PC tried again (woken, or its session dropped) gets this many more tries this far
// apart, about three minutes, before it fails.
const retries = 12, retryGap = 15000;
const validTag = tag => /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(tag ?? '');

export async function publishDraft({api, tag, token, fetch = waitingFetch, log = console.log}) {
  if (!validTag(tag)) throw new Error('invalid release tag');
  if (!token) throw new Error('missing repository release token');
  const headers = {Authorization: `token ${token}`, 'Content-Type': 'application/json'};
  const response = await fetch(`${api}/releases/tags/${encodeURIComponent(tag)}`, {headers, timeout: 30000});
  if (!response.ok) throw new Error(`release lookup: HTTP ${response.status}`);
  const release = await response.json();
  if (release.prerelease || !release.assets?.length) throw new Error('release must have its complete stable assets');
  if (!release.draft) { log(`${tag} is already published`); return; }
  const publish = await fetch(`${api}/releases/${release.id}`, {
    method: 'PATCH', headers, body: JSON.stringify({draft: false}), timeout: 30000});
  if (!publish.ok) throw new Error(`publish release: HTTP ${publish.status}`);
  log(`Published ${tag} at ${new Date().toISOString()}`);
}

// The request a PC's at-update takes for releases, each "release <owner/repo> <tag>", then when
// they asked (at-update task/answer.go Parse): several install in one pass (at-update#103).
export function releaseRequest(releases, since) {
  return `${releases.map(({repository, tag}) => `release ${repository} ${tag}`).join(' ')} since ${since}`;
}
// An at-update from before several releases in one request refuses one with its older grammar,
// naming one release alone; such a PC is asked for each release in turn instead.
export const takesOne = output => /forced command takes "release <owner\/repo> <tag> \[since <time>\]"/.test(output ?? '');

// Every PC's delivery of one release; the failures, each said once, are returned (none: every
// PC is done).
export function deliverRelease({repository, tag, ...rest}) {
  return deliverReleases({releases: [{repository, tag}], ...rest});
}
// What each PC's delivery did, for `pull-request change` (ORD-126): when it was asked and when it
// answered, its result, and from at-update's lines the hand-off's move: the roles it moved, kept
// and failed (at-update's "Started program ordos install (...; its move: moved 2 roles (a, b),
// kept 53)"), or the hand-off left pending. observe(pc, line) for each line a PC prints;
// settle(pc, result) once its delivery ends; record() the whole, written as a DELIVERY_V1 line and
// the step's `delivery` output.
const moveLine = /its move: moved (\d+) roles?(?: \(([^)]*)\))?, kept (\d+)(?:, failed (\d+) \(([^)]*)\))?/;
const listed = text => text ? text.split(', ').filter(Boolean) : [];
export function deliveryRecord(now = Date.now) {
  const pcs = new Map();
  const of = name => { if (!pcs.has(name)) pcs.set(name, {pc: name, start: now(), end: null, result: null, handoffs: []}); return pcs.get(name); };
  return {
    begin: name => { of(name); },
    observe(name, line) {
      if (name.includes(' ')) return; // the treadmill's wake, sent through the NAS
      const pc = of(name), move = line.match(moveLine);
      if (move) pc.handoffs.push({at: now(), program: line.match(/^Started program (.+?) \(/)?.[1] ?? '', moved: listed(move[2]), movedCount: Number(move[1]), kept: Number(move[3]), failed: listed(move[5])});
      else if (/^Started program /.test(line)) pc.handoffs.push({at: now(), program: line.match(/^Started program (.+?) \(/)?.[1] ?? ''});
      else if (/^pending: .*hand-off/.test(line)) pc.handoffs.push({at: now(), pending: line.replace(/^pending: /, '').slice(0, 300)});
    },
    settle(name, result) { const pc = of(name); pc.end = now(); pc.result = result; },
    record: () => [...pcs.values()],
  };
}
export function writeDelivery(record, {env = process.env, log = console.log} = {}) {
  const json = JSON.stringify({v: 1, pcs: record});
  log(`DELIVERY_V1 ${json}`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `delivery=${json}
`);
}

// Every PC's delivery of releases, all in one request to each PC: a landing's batch (MQ-11).
export async function deliverReleases({releases, server, env = process.env, pcs = machines,
  spawn = spawnProcess, fetch = waitingFetch, pause = sleep, log = console.log, temp = os.tmpdir(), record = deliveryRecord()}) {
  // at-update refuses any other request (task/queue.go validRelease); refusing it here says
  // so once rather than on every PC.
  if (!releases?.length) throw new Error('no release to deliver');
  for (const {repository, tag} of releases) if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !validTag(tag)) throw new Error(`not a release: ${repository} ${tag}`);
  const named = releases.map(release => release.repository.toLowerCase());
  if (new Set(named).size !== named.length) throw new Error(`a request names a repository once: ${releases.map(release => release.repository).join(', ')}`);
  const since = new Date().toISOString(), request = releaseRequest(releases, since);
  const main = `${server}/romaine-life/pipeline-templates/raw/branch/main/home-sync`;
  let work, hosts;
  function run(command, args) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args);
      let output = '';
      child.stdout.on('data', text => output += text);
      child.stderr.on('data', text => output += text);
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error(`${command}: exit ${code}: ${output.trim()}`)));
    });
  }
  // The job's own token for auth's audience, as suites/forgejo-token.mjs asks for one.
  async function jobToken() {
    const {ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer} = env;
    if (!url) throw new Error('the job needs enable-openid-connect: true for its SSH certificate');
    const response = await fetch(`${url}&audience=${encodeURIComponent(audience)}`, {
      headers: {Authorization: `bearer ${bearer}`}, timeout: 30000});
    if (!response.ok) throw new Error(`job token: HTTP ${response.status}`);
    return (await response.json()).value;
  }
  // A new key in a folder of its own and its certificate beside it, as ssh expects
  // (<key>-cert.pub). Neither the token nor the certificate is printed.
  async function mint(purpose) {
    const key = path.join(fs.mkdtempSync(path.join(work, `${purpose}-`)), 'key');
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    const token = await jobToken();
    const response = await fetch(`${auth}/api/auth/exchange/ssh-cert/forgejo`, {
      method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({public_key: fs.readFileSync(`${key}.pub`, 'utf8').trim(), purpose}),
      timeout: 30000});
    const answer = await response.json().catch(() => ({}));
    // auth's refusal says why (reason) and never repeats the token. What the token says of
    // this job (the claims auth's rules read, not secret) goes beside it, so a refused job
    // shows what a rule must name.
    if (!response.ok) {
      try {
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        console.log(`this job's token names: ${JSON.stringify(Object.fromEntries(['repository', 'ref', 'workflow', 'workflow_ref', 'event_name'].map(k => [k, claims[k]])))}`);
      } catch {}
    }
    if (!response.ok) throw new Error(`SSH certificate for ${purpose}: auth answered HTTP ${response.status} ${answer.reason ?? ''}: ${answer.error ?? 'no reason given'}`);
    if (typeof answer.certificate !== 'string' || !Number.isFinite(answer.valid_before)) throw new Error(`SSH certificate for ${purpose}: auth's answer has no certificate`);
    fs.writeFileSync(`${key}-cert.pub`, `${answer.certificate.trim()}\n`, {mode: 0o600});
    return {key, until: answer.valid_before * 1000};
  }
  // One certificate per purpose serves every connection made while it is valid, so the PCs
  // share one; a wait that outlives it (a woken PC's) gets a new one.
  const held = {};
  function credential(purpose) {
    const have = held[purpose];
    if (have && have.until - Date.now() > spare) return have.minted;
    const next = held[purpose] = {until: Infinity};
    next.minted = mint(purpose).then(made => { next.until = made.until; return made.key; });
    next.minted.catch(() => { if (held[purpose] === next) delete held[purpose]; });
    return next.minted;
  }
  async function ssh(name, purpose, destination, command, alias) {
    const key = await credential(purpose);
    return new Promise((resolve, reject) => {
      // The certificate forces its one command, which reads any command given as
      // SSH_ORIGINAL_COMMAND. Keepalives end the wait within a minute if a PC drops off mid-run.
      const child = spawn('ssh', ['-T', '-i', key, '-o', `CertificateFile=${key}-cert.pub`,
        '-o', 'IdentitiesOnly=yes',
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
        for (const line of lines) if (line.trim()) { log(`${name}: ${line}`); record.observe(name, line.trim()); }
      };
      child.stdout.on('data', print);
      child.stderr.on('data', print);
      child.on('error', reject);
      child.on('close', code => {
        if (partial.trim()) { log(`${name}: ${partial}`); record.observe(name, partial.trim()); }
        if (code === 0) return resolve();
        const error = new Error(`${name}: SSH exit ${code}`);
        // ssh's own word is its last line: no connection at all, or a session the network
        // dropped (a woken PC's, before its network is steady). Anything else, a refused
        // certificate or host key included, is a real failure.
        const last = code === 255 ? output.trim().split(/\r?\n/).at(-1) : '';
        error.unreachable = /timed out|No route to host|Could not resolve hostname|Network is unreachable/.test(last);
        error.dropped = !error.unreachable && /Timeout, server .* not responding|Connection reset|closed by remote host|Broken pipe|kex_exchange_identification|banner exchange/.test(last);
        error.output = output;
        reject(error);
      });
    });
  }
  const ask = (pc, text) => ssh(pc.name, pcPurpose, `${pc.user}@${pc.host ?? pc.name}`, text, pc.host && pc.name);
  // A PC whose at-update takes one release a request is asked for each in turn, in the batch's
  // order and with its "since"; once it has said so, its tries ask that way from the start.
  const single = new Set();
  async function install(pc) {
    if (releases.length > 1 && !single.has(pc.name)) {
      try { return await ask(pc, request); }
      catch (error) {
        if (error.unreachable || error.dropped || !takesOne(error.output)) throw error;
        log(`${pc.name}: its at-update takes one release a request, so it is asked for each of the ${releases.length} in turn`);
        single.add(pc.name);
      }
    }
    for (const release of releases) await ask(pc, releaseRequest([release], since));
  }
  // Asking again is safe: at-update runs one run at a time, and answers a request that a
  // run in progress or already finished meets (the same "since") from that run
  // (at-update task/follow.go), so what this prints is the PC's own result.
  async function deliver(pc, away) {
    let after, woken = false; // after: what the PC is being tried again after
    for (let tries = 0; ; tries++) {
      if (after) await pause(retryGap);
      try {
        return await install(pc);
      } catch (error) {
        // A refused certificate or a failed run is a real failure; only silence is absence.
        if (!error.unreachable && !error.dropped) throw error;
        if (error.unreachable && away.includes(pc.name)) {
          log(`${pc.name}: checked out and not reachable, so it takes the release at its next at-update run`);
          return 'away';
        }
        if (after && tries === retries) throw new Error(`${pc.name}: still not reachable ${retries * retryGap / 60000} minutes after ${after}`);
        if (error.dropped) {
          log(`${pc.name}: its session dropped, so it is asked again`);
          after ??= 'its session dropped';
          continue;
        }
        if (woken || (after && !pc.mac)) continue;
        if (!pc.mac) throw new Error(`${pc.name}: not reachable, and it isn't checked out (home-sync/checked-out.json)`);
      }
      // Docker's bridge drops LAN broadcasts, so the NAS sends the packet: the wake
      // certificate runs only sudo /usr/syno/sbin/synonet --wake E8:FF:1E:D8:9B:FB eth0.
      await ssh(`${pc.name} wake ${pc.mac}`, wakePurpose, 'Nelson@nas');
      log(`${pc.name}: asleep, so it was sent a wake packet`);
      after = 'its wake packet';
      woken = true;
    }
  }
  const response = await fetch(`${main}/checked-out.json`, {timeout: 30000});
  if (!response.ok) throw new Error(`checked-out PCs: HTTP ${response.status}`);
  const away = await response.json(), awayList = away;
  for (const name of away) if (!pcs.some(pc => pc.name === name)) throw new Error(`checked-out.json names ${name}, which isn't a home PC`);
  // The PCs' and the NAS's public host keys are pipeline-templates' file, read from main like
  // the checked-out list: a host whose key isn't in it is refused.
  const known = await fetch(`${main}/known_hosts`, {timeout: 30000});
  if (!known.ok) throw new Error(`home-sync/known_hosts: HTTP ${known.status}`);
  const keys = await known.text();
  if (!keys.split('\n').some(line => line.trim() && !line.trim().startsWith('#'))) throw new Error('home-sync/known_hosts holds no host keys, so no PC can be verified: add the PCs\' and the NAS\'s public host keys to it (pipeline-templates, main)');
  // Everything this run makes (keys, certificates, the host keys' copy) is in one folder only
  // this job reads, deleted when the last PC is done.
  work = fs.mkdtempSync(path.join(temp, 'deliver-'));
  try {
    hosts = path.join(work, 'known_hosts');
    fs.writeFileSync(hosts, keys, {mode: 0o600});
    const results = await Promise.allSettled(pcs.map(async pc => {
      record.begin(pc.name);
      try { const away = await deliver(pc, awayList); record.settle(pc.name, away === 'away' ? 'away' : 'ok'); }
      catch (error) { record.settle(pc.name, `failed: ${error.message}`.slice(0, 300)); throw error; }
    }));
    // A failure every PC shares (a refused certificate) is said once.
    return [...new Set(results.filter(result => result.status === 'rejected').map(result => result.reason.message))];
  } finally {
    fs.rmSync(work, {recursive: true, force: true});
    try { writeDelivery(record.record(), {env, log}); } catch (error) { log(`Delivery record not written: ${error.message}`); }
  }
}

export async function main(env = process.env) {
  requirePublish();
  const server = env.GITHUB_SERVER_URL, repository = env.GITHUB_REPOSITORY, tag = env.VERSION;
  await publishDraft({api: `${server}/api/v1/repos/${repository}`, tag, token: env.TOKEN});
  const failures = await deliverRelease({repository, tag, server, env});
  for (const message of failures) console.error(message);
  if (failures.length) process.exitCode = 1;
}

// A landing's batch (MQ-11, anvil stage 6b): the apps a library change released, each a complete
// draft its own release run left for the batch (release/batch.mjs), delivered together by
// pipeline-templates' deliver.yml, which anvil dispatches once every member's run has ended. Each
// draft is published, the repository's older releases' files pruned and its push mirrors synced,
// as release.mjs publish does for an app's release (what else it does, a batch's releases don't
// need); then every PC is asked once for them all, and installs them in one at-update pass.
//
// The batch, deliver.yml's input: {"version":1,"landing","releases":[{"repo","tag"}]}.
export function parseBatch(text) {
  let batch;
  try { batch = JSON.parse(text); } catch (error) { throw new Error(`batch isn't JSON: ${error.message}`); }
  if (!batch || typeof batch !== 'object' || Array.isArray(batch)) throw new Error('batch must be an object');
  const unknown = Object.keys(batch).filter(key => !['version', 'landing', 'releases'].includes(key));
  if (unknown.length) throw new Error(`batch: unknown field ${unknown.join(', ')}`);
  if (batch.version !== 1) throw new Error(`batch version ${JSON.stringify(batch.version)}: this run reads version 1`);
  if (typeof batch.landing !== 'string' || !/^[\w.:@/#-]{1,200}$/.test(batch.landing)) throw new Error(`batch landing ${JSON.stringify(batch.landing)} isn't anvil's name for a landing`);
  if (!Array.isArray(batch.releases) || !batch.releases.length) throw new Error('batch releases must list the releases it delivers');
  const releases = batch.releases.map((release, i) => {
    if (!release || typeof release !== 'object' || Object.keys(release).sort().join() !== 'repo,tag') throw new Error(`releases[${i}] must be {"repo","tag"}`);
    if (typeof release.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(release.repo) || !validTag(release.tag)) throw new Error(`releases[${i}]: not a release: ${release.repo} ${release.tag}`);
    return {repository: release.repo, tag: release.tag};
  });
  const named = releases.map(release => release.repository.toLowerCase());
  if (new Set(named).size !== named.length) throw new Error('batch releases name each repository once');
  return {landing: batch.landing, releases};
}

// Whether a release's draft is complete, as finalize decides it (protocol.mjs): every part's
// receipt is in, and finalize has made it stable. An incomplete one isn't published here: the run
// that completes it (an external part's callback, which never batches) publishes and delivers it.
export async function draftReadiness({api, tag, token, fetch = waitingFetch}) {
  if (!validTag(tag)) throw new Error('invalid release tag');
  const response = await fetch(`${api}/releases/tags/${encodeURIComponent(tag)}`, {headers: {Authorization: `token ${token}`}, timeout: 30000});
  if (!response.ok) throw new Error(`release lookup: HTTP ${response.status}`);
  const release = await response.json();
  if (!release.draft) return {ready: true};
  const {draftState, missingParts} = await import('./protocol.mjs');
  const value = draftState(release.body);
  if (!value) throw new Error("its draft holds no release plan, so it can't be told complete");
  if (value.plan.tag !== tag) throw new Error(`its draft's plan is ${value.plan.tag}'s`);
  const missing = missingParts(value);
  if (missing.length) return {ready: false, missing};
  if (release.prerelease) throw new Error('its draft has every part but was never finalized: its release run failed');
  return {ready: true};
}

// Each release published as its own run's publish job would publish it, each apart: one that
// fails, or is incomplete, leaves the others to go on. Returns each release's outcome:
// {repository, tag, published, incomplete?, errors}; a release published whose prune or mirror
// sync failed is still delivered, and still counts as failed.
export async function publishBatch({releases, server, token, fetch = waitingFetch, log = console.log,
  prune = pruneReleases, sync = async options => (await import('../release.mjs')).syncMirrors(options)}) {
  const outcomes = [];
  for (const {repository, tag} of releases) {
    const api = `${server}/api/v1/repos/${repository}`, say = line => log(`${repository}: ${line}`);
    const outcome = {repository, tag, published: false, errors: []};
    outcomes.push(outcome);
    try {
      const readiness = await draftReadiness({api, tag, token, fetch});
      if (!readiness.ready) {
        outcome.incomplete = readiness.missing;
        say(`${tag}'s draft still awaits ${readiness.missing.join(', ')}, so it isn't delivered with the batch: the run that completes it publishes and delivers it`);
        continue;
      }
      await publishDraft({api, tag, token, fetch, log: say});
      outcome.published = true;
    } catch (error) { outcome.errors.push(`publishing ${tag}: ${error.message}`); say(`::error::publishing ${tag} failed: ${error.message}`); continue; }
    for (const [what, step] of [['pruning older releases', () => prune({api, token, log: say})], ['syncing push mirrors', () => sync({token, url: api, log: say})]]) {
      try { await step(); }
      catch (error) { outcome.errors.push(`${what}: ${error.message}`); say(`::error::${what} failed: ${error.message}`); }
    }
  }
  return outcomes;
}
const pruneReleases = options => createRequire(import.meta.url)('../../actions/prune-releases/prune.js').prune(options);

// The batch: what published goes to every PC in one request each; then each release's outcome,
// and the run fails if any release or any PC did.
export async function batch(env = process.env, {publish = publishBatch, deliver = deliverReleases, log = console.log, error = console.error} = {}) {
  requirePublish();
  const server = env.GITHUB_SERVER_URL, {landing, releases} = parseBatch(env.BATCH ?? '');
  log(`Landing ${landing}: ${releases.map(release => `${release.repository} ${release.tag}`).join(', ')}`);
  const outcomes = await publish({releases, server, token: env.TOKEN});
  const published = outcomes.filter(outcome => outcome.published).map(({repository, tag}) => ({repository, tag}));
  const failures = published.length ? await deliver({releases: published, server, env}) : [];
  if (!published.length) log('No release of the batch published, so no PC is asked');
  for (const message of failures) error(message);
  log(`Landing ${landing}, each release:`);
  for (const outcome of outcomes) {
    const said = outcome.incomplete ? `not delivered here: its draft awaits ${outcome.incomplete.join(', ')}` : outcome.published ? (failures.length ? 'published; a PC failed (above)' : 'published and delivered') : 'not published';
    log(`  ${outcome.repository} ${outcome.tag}: ${said}${outcome.errors.length ? `; failed: ${outcome.errors.join('; ')}` : ''}`);
  }
  const failed = outcomes.some(outcome => outcome.errors.length) || failures.length > 0;
  if (failed) process.exitCode = 1;
  return {outcomes, failures, failed};
}
// After the PCs have them: each repository's older releases' files pruned again, as the
// release suite's deliver-prune job does, each apart.
export async function pruneBatch(env = process.env, {prune = pruneReleases} = {}) {
  requirePublish();
  const {releases} = parseBatch(env.BATCH ?? ''), failed = [];
  for (const {repository} of releases) {
    try { await prune({api: `${env.GITHUB_SERVER_URL}/api/v1/repos/${repository}`, token: env.TOKEN, log: line => console.log(`${repository}: ${line}`)}); }
    catch (error) { failed.push(repository); console.error(`${repository}: pruning failed: ${error.message}`); }
  }
  if (failed.length) process.exitCode = 1;
  return failed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  const run = command === 'batch' ? batch : command === 'prune' ? pruneBatch : command === undefined ? main : null;
  if (!run) throw new Error('deliver.mjs [batch | prune]');
  await run().catch(error => { console.error(error.message); process.exitCode = 1; });
}
