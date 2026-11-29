import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {audience, auth, deliverRelease, machines, publishDraft} from '../release/deliver.mjs';
import {suites} from '../lib.mjs';

test('the draft is published only complete and stable, and its token never reaches the log', async () => {
  const cases = [
    {name: 'ready draft', methods: ['GET', 'PATCH']},
    {name: 'empty draft', empty: true, error: /complete stable assets/, methods: ['GET']},
    {name: 'prerelease', prerelease: true, error: /complete stable assets/, methods: ['GET']},
    {name: 'lookup denied', getDenied: true, error: /release lookup: HTTP 403/, methods: ['GET']},
    {name: 'publication denied', patchDenied: true, error: /publish release: HTTP 403/, methods: ['GET', 'PATCH']},
    {name: 'already public', draft: false, methods: ['GET']},
    {name: 'no token', token: '', error: /missing repository release token/, methods: []},
    {name: 'invalid tag', tag: '../other', error: /invalid release tag/, methods: []},
  ];
  for (const current of cases) {
    const methods = [], logs = [];
    const fetch = async (url, options = {}) => {
      const method = options.method ?? 'GET';
      methods.push(method);
      assert.equal(options.headers.Authorization, 'token ci-release-token');
      if (method === 'GET') {
        assert.equal(url, 'https://f.example/api/v1/repos/o/r/releases/tags/v1.2.3');
        return {ok: !current.getDenied, status: current.getDenied ? 403 : 200, json: async () => ({id: 7, draft: current.draft !== false,
          prerelease: !!current.prerelease, assets: current.empty ? [] : [{name: 'tool.exe'}]})};
      }
      assert.equal(method, 'PATCH');
      assert.equal(url, 'https://f.example/api/v1/repos/o/r/releases/7');
      assert.deepEqual(JSON.parse(options.body), {draft: false});
      return {ok: !current.patchDenied, status: current.patchDenied ? 403 : 200};
    };
    const publish = publishDraft({api: 'https://f.example/api/v1/repos/o/r', tag: current.tag ?? 'v1.2.3', token: current.token ?? 'ci-release-token', fetch, log: line => logs.push(line)});
    if (current.error) await assert.rejects(publish, current.error, current.name); else await publish;
    assert.deepEqual(methods, current.methods, current.name);
    assert.ok(!logs.join('\n').includes('ci-release-token'), current.name);
  }
});

test("the inventory is home-sync.yml's", () => {
  const yaml = fs.readFileSync(path.join(suites, '..', '.forgejo', 'workflows', 'home-sync.yml'), 'utf8').replaceAll('\r', '');
  const inventory = yaml.match(/MACHINES: >-\n([\s\S]*?)\n\s+CHECKED_OUT:/);
  assert.ok(inventory, 'test must read the real inventory');
  assert.deepEqual(machines, JSON.parse(inventory[1]));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(suites, '..', 'home-sync', 'checked-out.json'), 'utf8')).filter(name => !machines.some(pc => pc.name === name)), [], 'checked-out.json names only home PCs');
});

// The destination follows the options; a PC's call adds the release request.
const dest = args => args.find(a => a.includes('@'));
const silent = [255, 'ssh: connect to host pc port 22: Connection timed out'];
const server = 'https://f.example', main = `${server}/romaine-life/pipeline-templates/raw/branch/main/home-sync`;
const identity = {ACTIONS_ID_TOKEN_REQUEST_URL: 'https://f.example/id?run=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token'};
// One delivery with ssh, ssh-keygen, auth and Forgejo stood in for. An answer list is used in
// order, its last answer repeating.
async function attempt(t, current) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-test-'));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const calls = [], logs = [], used = {}, minted = [];
  const spawn = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    if (command === 'ssh-keygen') {
      fs.writeFileSync(`${args.at(-1)}.pub`, 'ssh-ed25519 AAAAkey job\n');
      setImmediate(() => child.emit('close', 0));
      return child;
    }
    assert.equal(command, 'ssh');
    const destination = dest(args);
    // The key, its certificate and the host keys are this run's files, there when ssh starts.
    const key = args[args.indexOf('-i') + 1];
    assert.ok(key.startsWith(temp), 'the key is in the run\'s folder');
    assert.equal(fs.readFileSync(`${key}-cert.pub`, 'utf8'), 'ssh-ed25519-cert-v01@openssh.com AAAAcert\n');
    assert.ok(args.includes(`CertificateFile=${key}-cert.pub`));
    const hosts = args.find(a => a.startsWith('UserKnownHostsFile=')).slice('UserKnownHostsFile='.length);
    assert.equal(fs.readFileSync(hosts, 'utf8'), 'nas ssh-ed25519 AAAAhost\n');
    calls.push(args);
    const list = current.answers?.[destination] ?? [[0, '']];
    const n = used[destination] = (used[destination] ?? 0) + 1;
    const [status, text] = list[Math.min(n, list.length) - 1];
    setImmediate(() => { if (text) (status ? child.stderr : child.stdout).emit('data', Buffer.from(text)); child.emit('close', status); });
    return child;
  };
  const fetch = async (url, options = {}) => {
    if (url === `${main}/checked-out.json`) return {ok: !current.listStatus, status: current.listStatus ?? 200, json: async () => current.away ?? []};
    if (url === `${main}/known_hosts`) return {ok: true, status: 200, text: async () => current.hosts ?? 'nas ssh-ed25519 AAAAhost\n'};
    if (url.startsWith(identity.ACTIONS_ID_TOKEN_REQUEST_URL)) {
      assert.equal(new URL(url).searchParams.get('audience'), audience);
      assert.equal(options.headers.Authorization, 'bearer request-token');
      return {ok: true, status: 200, json: async () => ({value: 'job-jwt'})};
    }
    assert.equal(url, `${auth}/api/auth/exchange/ssh-cert/forgejo`);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer job-jwt');
    const body = JSON.parse(options.body);
    assert.equal(body.public_key, 'ssh-ed25519 AAAAkey job');
    minted.push(body.purpose);
    if (current.refused) return {ok: false, status: 403, json: async () => ({error: 'the workflow may not ask for this purpose', reason: 'purpose_not_allowed'})};
    return {ok: true, status: 200, json: async () => ({certificate: 'ssh-ed25519-cert-v01@openssh.com AAAAcert', valid_before: Math.floor((Date.now() + (current.life ?? 600000)) / 1000)})};
  };
  const options = {repository: current.repository ?? 'romaine-life/at-update', tag: current.tag ?? 'v1.2.3', server, env: current.env ?? identity,
    spawn, fetch, pause: async () => {}, log: line => logs.push(line), temp};
  let failures, error;
  try { failures = await deliverRelease(options); } catch (caught) { error = caught; }
  // Nothing of the run (keys, certificates, host keys) is left behind.
  assert.deepEqual(fs.readdirSync(temp), [], `${current.name}: the run's folder is removed`);
  return {calls, logs, minted, failures, error};
}

test("each PC's delivery waits for its result, and only a checked-out PC may be absent", async t => {
  const cases = [
    {name: 'every PC delivers', answers: {'nelson@nelsonpc': [[0, 'step: tools\nup to date\n']]}, failures: [], wakes: 0,
      logs: [/^nelsonpc: step: tools$/m, /^nelsonpc: up to date$/m]},
    {name: 'a silent PC that is not checked out fails the release', answers: {'upstairspc@upstairspc': [silent]}, failures: [/upstairspc: not reachable, and it isn't checked out/], wakes: 0},
    {name: 'a checked-out silent PC is left for later', away: ['nelsonlaptop'], answers: {'nelsonlaptopuser@100.100.110.91': [silent]}, failures: [], wakes: 0,
      logs: [/nelsonlaptop: checked out and not reachable/]},
    {name: 'a checked-out PC that answers still takes the release', away: ['nelsonlaptop'], failures: [], wakes: 0},
    {name: 'the treadmill is woken and delivered to once it answers', answers: {'nelsontreadmill@treadmill': [silent, silent, [0, 'up to date']]}, failures: [], wakes: 1,
      tries: {treadmill: 3}, logs: [/treadmill: asleep, so it was sent a wake packet/, /^treadmill: up to date$/m]},
    {name: 'a treadmill that never answers fails after its tries', answers: {'nelsontreadmill@treadmill': [silent]}, failures: [/treadmill: still not reachable 3 minutes after its wake packet/], wakes: 1,
      tries: {treadmill: 13}},
    {name: 'a refused certificate', answers: {'nelson@nelsonpc': [[255, 'Permission denied (publickey).']]}, failures: [/nelsonpc: SSH exit 255/], wakes: 0},
    {name: 'the treadmill refuses its host key and is not woken', answers: {'nelsontreadmill@treadmill': [[255, 'Host key verification failed.']]}, failures: [/treadmill: SSH exit 255/], wakes: 0},
    {name: 'a PC whose at-update run fails', answers: {'upstairspc@upstairspc': [[1, 'error: install failed']]}, failures: [/upstairspc: SSH exit 1/], wakes: 0,
      logs: [/^upstairspc: error: install failed$/m]},
    {name: 'a failed wake', answers: {'nelsontreadmill@treadmill': [[255, 'No route to host']], 'Nelson@nas': [[1, 'synonet failed']]}, failures: [/treadmill wake E8:FF:1E:D8:9B:FB: SSH exit 1/], wakes: 1},
  ];
  for (const current of cases) {
    const {calls, logs, minted, failures, error} = await attempt(t, current);
    assert.equal(error, undefined, current.name);
    assert.equal(failures.length, current.failures.length, `${current.name}: ${failures.join('; ')}`);
    current.failures.forEach((pattern, i) => assert.match(failures[i], pattern, current.name));
    const wakes = calls.filter(args => dest(args) === 'Nelson@nas');
    assert.equal(wakes.length, current.wakes, `${current.name}: wake packets`);
    for (const pc of machines) {
      const mine = calls.filter(args => dest(args) === `${pc.user}@${pc.host ?? pc.name}`);
      assert.equal(mine.length, current.tries?.[pc.name] ?? 1, `${current.name}: ${pc.name} tries`);
      // A PC reached at another address still has its host key checked under its name.
      for (const args of mine) assert.equal(args.includes(`HostKeyAlias=${pc.name}`), !!pc.host, `${current.name}: ${pc.name} host key`);
    }
    if (wakes.length) assert.ok(calls.indexOf(wakes[0]) > calls.findIndex(args => dest(args) === 'nelsontreadmill@treadmill'), 'a wake follows the silent attempt');
    for (const args of calls) {
      const command = args.slice(args.indexOf(dest(args)) + 1);
      if (dest(args) === 'Nelson@nas') assert.equal(command.length, 0, 'the wake sends no command');
      else {
        assert.equal(command.length, 1, 'the request is one argument');
        assert.match(command[0], /^release romaine-life\/at-update v1\.2\.3 since \d{4}-\d\d-\d\dT[\d:.]+Z$/, current.name);
      }
      for (const option of ['ConnectionAttempts=1', 'StrictHostKeyChecking=yes', 'BatchMode=yes', 'IdentitiesOnly=yes', 'ServerAliveInterval=15']) assert.ok(args.includes(option), `${current.name}: ${option}`);
    }
    // The PCs share one certificate; the wake has its own purpose.
    assert.deepEqual(minted.sort(), wakes.length ? ['at-update-release', 'treadmill-wake'] : ['at-update-release'], current.name);
    for (const pattern of current.logs || []) assert.match(logs.join('\n'), pattern, current.name);
    assert.ok(!logs.concat(failures).join('\n').match(/job-jwt|request-token|AAAAcert/), `${current.name}: no token or certificate is printed`);
  }
});

test('a delivery that cannot start says why once and reaches no PC', async t => {
  const cases = [
    {name: 'an unknown checked-out PC', away: ['oldpc'], error: /checked-out\.json names oldpc, which isn't a home PC/},
    {name: 'the checked-out list cannot be read', listStatus: 500, error: /checked-out PCs: HTTP 500/},
    {name: 'no host keys', hosts: '# none yet\n', error: /home-sync\/known_hosts holds no host keys/},
    {name: 'not a repository', repository: 'at-update', error: /not a release: at-update v1\.2\.3/},
    {name: 'not a tag', tag: 'v1 && reboot', error: /not a release/},
  ];
  for (const current of cases) {
    const {calls, error} = await attempt(t, current);
    assert.match(error?.message ?? '', current.error, current.name);
    assert.equal(calls.length, 0, current.name);
  }
  // A job with no identity (a called workflow's, at-update's run 180), or one auth refuses,
  // fails every PC with the one reason, said once.
  const without = await attempt(t, {name: 'no job identity', env: {}});
  assert.deepEqual(without.failures, ['the job needs enable-openid-connect: true for its SSH certificate']);
  assert.equal(without.calls.length, 0);
  const refused = await attempt(t, {name: 'auth refuses the purpose', refused: true});
  assert.deepEqual(refused.failures, ['SSH certificate for at-update-release: auth answered HTTP 403 purpose_not_allowed: the workflow may not ask for this purpose']);
  assert.equal(refused.calls.length, 0);
});

test('a certificate with under a minute left is replaced for the next connection', async t => {
  // Forty seconds of life: every connection after the one it was made for asks again.
  const {minted, failures} = await attempt(t, {name: 'short-lived', life: 40000, answers: {'nelsontreadmill@treadmill': [silent, silent, [0, 'up to date']]}});
  assert.deepEqual(failures, []);
  assert.equal(minted.filter(purpose => purpose === 'treadmill-wake').length, 1);
  assert.ok(minted.filter(purpose => purpose === 'at-update-release').length >= 3, minted.join(','));
});
