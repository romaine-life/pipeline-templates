import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {audience, auth, batch, deliverRelease, deliverReleases, draftReadiness, machines, parseBatch, publishBatch, publishDraft, pruneBatch, releaseRequest, takesOne} from '../release/deliver.mjs';
import {draftState, missingParts, releaseParts} from '../release/protocol.mjs';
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

test('checked-out.json names only home PCs', () => {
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
  const {options, calls, logs, minted, pauses, temp} = harness(t, current);
  let failures, error;
  try { failures = await (current.releases ? deliverReleases({...options, releases: current.releases}) : deliverRelease(options)); } catch (caught) { error = caught; }
  // Nothing of the run (keys, certificates, host keys) is left behind.
  assert.deepEqual(fs.readdirSync(temp), [], `${current.name}: the run's folder is removed`);
  return {calls, logs, minted, failures, error, pauses};
}
// The stand-ins attempt delivers with: deliverRelease's options, and what they saw.
function harness(t, current) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-test-'));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const calls = [], logs = [], used = {}, minted = [], pauses = [];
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
    spawn, fetch, pause: async ms => { pauses.push(ms); }, log: line => logs.push(line), temp};
  return {options, calls, logs, minted, pauses, temp};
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
    // at-home-tools v1.0.579's run 4286: the woken treadmill's first session attached to the
    // run its wake started, then its network dropped it; asked again, it answers from that run.
    {name: 'a woken PC whose session drops is asked again and reports its run', answers: {'nelsontreadmill@treadmill': [
      [255, 'ssh: connect to host treadmill port 22: Connection timed out'],
      [255, [
        'waiting for the run already in progress',
        '2026-11-29T23:10:52.272-08:00 pid=14816 info run started',
        '2026-11-29T23:10:52.273-08:00 pid=14816 info step name="Defender exclusion"',
        '2026-11-29T23:10:54.246-08:00 pid=14816 info step name="signing certificate"',
        '2026-11-29T23:10:54.251-08:00 pid=14816 info step name="Forgejo token"',
        '2026-11-29T23:10:55.027-08:00 pid=14816 info step name="app repositories"',
        'Timeout, server treadmill not responding.'].join('\n')],
      [0, 'already answered by the run that started at 11:10:52 PM\nUpgraded tool at-home-tools from v1.0.578 to v1.0.579 (a new release was published)\n']]},
    failures: [], wakes: 1, tries: {treadmill: 3}, pauses: 2,
    logs: [/^treadmill: asleep, so it was sent a wake packet$/m, /^treadmill: Timeout, server treadmill not responding\.$/m,
      /^treadmill: its session dropped, so it is asked again$/m, /^treadmill: Upgraded tool at-home-tools from v1\.0\.578 to v1\.0\.579/m]},
    {name: 'a PC whose session drops mid-run is asked again without a wake', answers: {'upstairspc@upstairspc': [[255, 'info step name="app at-home-tools"\nConnection to upstairspc closed by remote host.'], [0, 'up to date']]},
      failures: [], wakes: 0, tries: {upstairspc: 2}, pauses: 1, logs: [/^upstairspc: its session dropped, so it is asked again$/m, /^upstairspc: up to date$/m]},
    {name: 'a session that keeps dropping fails after its tries', answers: {'nelson@nelsonpc': [[255, 'client_loop: send disconnect: Broken pipe']]},
      failures: [/^nelsonpc: still not reachable 3 minutes after its session dropped$/], wakes: 0, tries: {nelsonpc: 13}, pauses: 12},
    {name: 'a reset during the key exchange is asked again', answers: {'nelson@nelsonpc': [[255, 'kex_exchange_identification: read: Connection reset by peer'], [0, 'up to date']]},
      failures: [], wakes: 0, tries: {nelsonpc: 2}},
    // Only ssh's own last line says how the session ended, never a line of the PC's run.
    {name: "a PC's own timed-out line is not silence", answers: {'nelson@nelsonpc': [[255, 'error: GET example: timed out\nTimeout, server nelsonpc not responding.'], [0, 'up to date']]},
      failures: [], wakes: 0, tries: {nelsonpc: 2}},
    {name: 'a run that fails after a reconnect fails at once', answers: {'nelsontreadmill@treadmill': [silent, [255, 'Timeout, server treadmill not responding.'], [1, 'error: install failed']]},
      failures: [/^treadmill: SSH exit 1$/], wakes: 1, tries: {treadmill: 3}, logs: [/^treadmill: error: install failed$/m]},
    {name: 'a refused certificate after a reconnect fails at once', answers: {'upstairspc@upstairspc': [[255, 'Connection reset by 10.0.0.2 port 22'], [255, 'Permission denied (publickey).']]},
      failures: [/^upstairspc: SSH exit 255$/], wakes: 0, tries: {upstairspc: 2}},
    {name: 'a PC that drops and then goes silent is tried until its tries run out', answers: {'upstairspc@upstairspc': [[255, 'Broken pipe'], silent]},
      failures: [/^upstairspc: still not reachable 3 minutes after its session dropped$/], wakes: 0, tries: {upstairspc: 13}},
    {name: 'an awake treadmill that drops, then sleeps, is woken', answers: {'nelsontreadmill@treadmill': [[255, 'Timeout, server treadmill not responding.'], silent, [0, 'up to date']]},
      failures: [], wakes: 1, tries: {treadmill: 3}},
  ];
  for (const current of cases) {
    const {calls, logs, minted, failures, error, pauses} = await attempt(t, current);
    assert.equal(error, undefined, current.name);
    // strip-owner (agent-tools pr/pcwords.go gaveUp) reads these as a PC's failure: a PC
    // asked again and delivered never has one in the log.
    if (!current.failures.length) assert.doesNotMatch(logs.join('\n'), /^\w+: (SSH exit |not reachable|still not reachable)/m, `${current.name}: no failure line`);
    assert.equal(failures.length, current.failures.length, `${current.name}: ${failures.join('; ')}`);
    current.failures.forEach((pattern, i) => assert.match(failures[i], pattern, current.name));
    if (current.pauses !== undefined) assert.deepEqual(pauses, Array(current.pauses).fill(15000), `${current.name}: pauses`);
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

// A landing's batch (MQ-11): every release in one request to each PC, which at-update installs in
// one pass (at-update#103).
const batchOf = [{repository: 'romaine-life/at-update', tag: 'v1.2.3'}, {repository: 'romaine-life/fzt-terminal', tag: 'v0.9.12'}];
const sent = (calls, user) => calls.filter(args => dest(args) === user).map(args => args.at(-1));
// The refusal an at-update from before several releases a request gives one (its older Parse).
const oldRefusal = `at-update's forced command takes "release <owner/repo> <tag> [since <time>]" or "since <time>", not "release romaine-life/at-update v1.2.3 release romaine-life/fzt-terminal v0.9.12 since 2026-12-01T10:00:00Z"`;

test('a batch is one request to each PC naming every release, all with one since', async t => {
  const {calls, failures} = await attempt(t, {name: 'batch', releases: batchOf});
  assert.deepEqual(failures, []);
  const requests = calls.map(args => args.at(-1));
  assert.equal(requests.length, machines.length);
  assert.match(requests[0], /^release romaine-life\/at-update v1\.2\.3 release romaine-life\/fzt-terminal v0\.9\.12 since \d{4}-\d\d-\d\dT[\d:.]+Z$/);
  assert.equal(new Set(requests).size, 1, 'every PC is asked the same');
  assert.equal(releaseRequest(batchOf, '2026-12-01T10:00:00.000Z'), 'release romaine-life/at-update v1.2.3 release romaine-life/fzt-terminal v0.9.12 since 2026-12-01T10:00:00.000Z');
  assert.equal(releaseRequest([batchOf[0]], 'T'), 'release romaine-life/at-update v1.2.3 since T');
});

test("a PC whose at-update takes one release a request is asked for each in turn, and only that refusal does it", async t => {
  const answers = {'nelson@nelsonpc': [[1, oldRefusal], [0, 'up to date'], [0, 'up to date']]};
  const {calls, failures, logs} = await attempt(t, {name: 'older at-update', releases: batchOf, answers});
  assert.deepEqual(failures, []);
  const mine = sent(calls, 'nelson@nelsonpc'), since = mine[0].match(/ since (\S+)$/)[1];
  assert.deepEqual(mine, [releaseRequest(batchOf, since), releaseRequest([batchOf[0]], since), releaseRequest([batchOf[1]], since)]);
  assert.match(logs.join('\n'), /^nelsonpc: its at-update takes one release a request, so it is asked for each of the 2 in turn$/m);
  // The other PCs took the batch at once.
  assert.equal(sent(calls, 'upstairspc@upstairspc').length, 1);
  // A failure that isn't that refusal is the PC's result, asked nothing more.
  const failed = await attempt(t, {name: 'a failed batch', releases: batchOf, answers: {'nelson@nelsonpc': [[1, 'error: install failed']]}});
  assert.deepEqual(failed.failures, ['nelsonpc: SSH exit 1']);
  assert.equal(sent(failed.calls, 'nelson@nelsonpc').length, 1);
  // A release a PC fails on its own fails it, and the rest aren't asked.
  const second = await attempt(t, {name: 'one of them fails', releases: batchOf, answers: {'nelson@nelsonpc': [[1, oldRefusal], [1, 'error: install failed']]}});
  assert.deepEqual(second.failures, ['nelsonpc: SSH exit 1']);
  assert.equal(sent(second.calls, 'nelson@nelsonpc').length, 2);
  // A PC that fell back and dropped its session is asked one at a time from the start.
  const dropped = await attempt(t, {name: 'fell back, then dropped', releases: batchOf, answers: {'nelson@nelsonpc': [[1, oldRefusal], [255, 'Connection reset by 10.0.0.2 port 22'], [0, 'ok'], [0, 'ok']]}});
  assert.deepEqual(dropped.failures, []);
  assert.deepEqual(sent(dropped.calls, 'nelson@nelsonpc').map(text => text.split(' since ')[0]), [releaseRequest(batchOf, 'x').split(' since ')[0], 'release romaine-life/at-update v1.2.3', 'release romaine-life/at-update v1.2.3', 'release romaine-life/fzt-terminal v0.9.12']);
  assert.equal(takesOne(oldRefusal), true);
  assert.equal(takesOne(`at-update's forced command takes "release <owner/repo> <tag> [release <owner/repo> <tag> ...] [since <time>]" or "since <time>", not "x"`), false);
});

test('a batch names each repository once, each a release', async t => {
  for (const [releases, why] of [[[batchOf[0], batchOf[0]], /names a repository once/], [[], /no release to deliver/], [[{repository: 'x', tag: 'v1'}], /not a release/]]) {
    const {error, calls} = await attempt(t, {name: String(why), releases});
    assert.match(error?.message ?? '', why);
    assert.equal(calls.length, 0);
  }
});

test("deliver.yml's batch is anvil's landing and its releases, each named once", () => {
  const text = JSON.stringify({version: 1, landing: 'romaine-life/logline#41', releases: [{repo: 'romaine-life/at-update', tag: 'v1.2.3'}, {repo: 'romaine-life/fzt-terminal', tag: 'v0.9.12'}]});
  assert.deepEqual(parseBatch(text), {landing: 'romaine-life/logline#41', releases: batchOf});
  for (const [value, why] of [[{version: 2}, /version 2/], [{version: 1, landing: 'x y', releases: []}, /landing/], [{version: 1, landing: 'l', releases: []}, /must list/],
    [{version: 1, landing: 'l', releases: [{repo: 'o/a', tag: 'v1', extra: 1}]}, /must be \{"repo","tag"\}/], [{version: 1, landing: 'l', releases: [{repo: 'o/a', tag: 'v1'}, {repo: 'O/A', tag: 'v2'}]}, /each repository once/],
    [{version: 1, landing: 'l', releases: [{repo: 'o/a', tag: '../x'}]}, /not a release/], [{version: 1, landing: 'l', releases: [], more: 1}, /unknown field more/]]) assert.throws(() => parseBatch(JSON.stringify(value)), why);
  assert.throws(() => parseBatch('nope'), /isn't JSON/);
});


// A release's draft as reserve and its parts leave it (protocol.mjs): its plan and the receipts in.
const draftBody = (tag, {external = [], receipts = ['local']} = {}) => `Joined release from ${'a'.repeat(40)}.\n\n<!-- ci-release-v2\n${JSON.stringify({plan: {version: 1, tag, sha: 'a'.repeat(40), local: true, external: external.map(id => ({id, workflow: 'build.yml'}))}, receipts: Object.fromEntries(receipts.map(id => [id, {id}])), requests: {}})}\n-->`;
// Forgejo's releases, by repository: each a draft (or published) as given; PATCH publishes.
function releasesOf(drafts) {
  const done = [];
  const fetch = async (url, options = {}) => {
    assert.equal(options.headers.Authorization, 'token write-token');
    const repo = url.match(/repos\/(.+?)\/releases/)[1], method = options.method ?? 'GET';
    done.push(`${method} ${repo}`);
    const release = drafts[repo];
    if (release.lookup) return {ok: false, status: release.lookup};
    if (method === 'GET') return {ok: true, status: 200, json: async () => ({id: 7, draft: true, prerelease: false, assets: [{name: 'app.exe'}], ...release})};
    return {ok: true, status: 200};
  };
  return {fetch, done};
}
const three = [...batchOf, {repository: 'romaine-life/spirelens', tag: 'v2.0.4'}];

test("a batch publishes each complete draft in its own repository with the batch's token, prunes and syncs it, and goes on past one that fails", async () => {
  const {fetch, done} = releasesOf({'romaine-life/at-update': {body: draftBody('v1.2.3')}, 'romaine-life/fzt-terminal': {lookup: 500}, 'romaine-life/spirelens': {body: draftBody('v2.0.4')}});
  const logs = [], steps = [];
  const outcomes = await publishBatch({releases: three, server: 'https://f.example', token: 'write-token', fetch, log: line => logs.push(line),
    prune: async ({api, token}) => { assert.equal(token, 'write-token'); steps.push(`prune ${api.split('/repos/')[1]}`); if (api.endsWith('spirelens')) throw new Error('HTTP 502'); },
    sync: async ({url, token}) => { assert.equal(token, 'write-token'); steps.push(`sync ${url.split('/repos/')[1]}`); }});
  assert.deepEqual(outcomes.map(({repository, published, errors}) => [repository, published, errors]), [
    ['romaine-life/at-update', true, []],
    ['romaine-life/fzt-terminal', false, ['publishing v0.9.12: release lookup: HTTP 500']],
    ['romaine-life/spirelens', true, ['pruning older releases: HTTP 502']]]);
  assert.deepEqual(done, ['GET romaine-life/at-update', 'GET romaine-life/at-update', 'PATCH romaine-life/at-update', 'GET romaine-life/fzt-terminal', 'GET romaine-life/spirelens', 'GET romaine-life/spirelens', 'PATCH romaine-life/spirelens']);
  // A failed prune doesn't skip the mirror sync.
  assert.deepEqual(steps, ['prune romaine-life/at-update', 'sync romaine-life/at-update', 'prune romaine-life/spirelens', 'sync romaine-life/spirelens']);
  assert.match(logs.join('\n'), /romaine-life\/fzt-terminal: ::error::publishing v0\.9\.12 failed/);
});

test("a draft still awaiting a part isn't published with the batch: the run that completes it delivers it", async () => {
  const {fetch, done} = releasesOf({'romaine-life/at-update': {body: draftBody('v1.2.3', {external: ['msix'], receipts: ['local']})}, 'romaine-life/fzt-terminal': {body: draftBody('v0.9.12')}});
  const logs = [];
  const outcomes = await publishBatch({releases: batchOf, server: 'https://f.example', token: 'write-token', fetch, log: line => logs.push(line), prune: async () => {}, sync: async () => {}});
  assert.deepEqual(outcomes.map(({published, incomplete, errors}) => [published, incomplete, errors]), [[false, ['msix'], []], [true, undefined, []]]);
  assert.ok(!done.includes('PATCH romaine-life/at-update'));
  assert.match(logs.join('\n'), /^romaine-life\/at-update: v1\.2\.3's draft still awaits msix, so it isn't delivered with the batch: the run that completes it publishes and delivers it$/m);
  // Readiness as finalize reads it: a draft with every part but never made stable failed its run;
  // one with no plan can't be told complete; a published one is ready as it is.
  const read = release => draftReadiness({api: 'https://f.example/api/v1/repos/o/a', tag: 'v1.2.3', token: 'write-token', fetch: releasesOf({'o/a': release}).fetch});
  await assert.rejects(read({body: draftBody('v1.2.3'), prerelease: true}), /never finalized/);
  await assert.rejects(read({body: 'Built from x.'}), /holds no release plan/);
  await assert.rejects(read({body: draftBody('v1.2.4')}), /plan is v1\.2\.4's/);
  assert.deepEqual(await read({draft: false, body: ''}), {ready: true});
  assert.deepEqual(releaseParts({local: true, external: [{id: 'msix'}]}), ['local', 'msix']);
  assert.deepEqual(missingParts(draftState(draftBody('v1', {external: ['msix', 'dll'], receipts: ['local', 'dll']}))), ['msix']);
  assert.equal(draftState('no plan here'), null);
});

test("a batch delivers what published, says each release's outcome, and fails when any release or PC did", async () => {
  const saved = process.exitCode, env = {GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', DEFAULT_BRANCH: 'main'};
  const old = {...process.env};
  Object.assign(process.env, env);
  const input = JSON.stringify({version: 1, landing: 'romaine-life/logline#41', releases: three.map(({repository, tag}) => ({repo: repository, tag}))});
  try {
    const run = async (outcomes, failures = []) => {
      const asked = [], logs = [], errors = [];
      process.exitCode = undefined;
      const result = await batch({...env, GITHUB_SERVER_URL: 'https://f.example', TOKEN: 'write-token', BATCH: input},
        {publish: async () => outcomes, deliver: async ({releases}) => { asked.push(...releases); return failures; }, log: line => logs.push(line), error: line => errors.push(line)});
      return {asked, logs: logs.join('\n'), errors, result, code: process.exitCode};
    };
    const outcome = (i, over = {}) => ({repository: three[i].repository, tag: three[i].tag, published: true, errors: [], ...over});
    const mixed = await run([outcome(0), outcome(1, {published: false, errors: ['publishing v0.9.12: HTTP 500']}), outcome(2, {published: false, incomplete: ['msix']})]);
    assert.deepEqual(mixed.asked, [three[0]]);
    assert.equal(mixed.code, 1);
    assert.match(mixed.logs, /romaine-life\/at-update v1\.2\.3: published and delivered$/m);
    assert.match(mixed.logs, /romaine-life\/fzt-terminal v0\.9\.12: not published; failed: publishing v0\.9\.12: HTTP 500$/m);
    assert.match(mixed.logs, /romaine-life\/spirelens v2\.0\.4: not delivered here: its draft awaits msix$/m);
    // All well: every release to every PC, and the run passes.
    const well = await run([outcome(0), outcome(1), outcome(2)]);
    assert.deepEqual([well.asked.length, well.code, well.result.failed], [3, undefined, false]);
    // A PC that fails fails the run; nothing published asks no PC.
    const pc = await run([outcome(0)], ['nelsonpc: SSH exit 1']);
    assert.deepEqual([pc.code, pc.errors], [1, ['nelsonpc: SSH exit 1']]);
    const none = await run([outcome(0, {published: false, incomplete: ['msix']})]);
    assert.deepEqual([none.asked, none.code], [[], undefined]);
    assert.match(none.logs, /No release of the batch published, so no PC is asked/);
    // The prune after delivery goes on past a repository that fails, and fails the run.
    process.exitCode = undefined;
    const pruned = [], quiet = console.log, loud = console.error;
    console.log = () => {}; console.error = () => {};
    let failed;
    try { failed = await pruneBatch({...env, GITHUB_SERVER_URL: 'https://f.example', TOKEN: 'write-token', BATCH: input}, {prune: async ({api}) => { pruned.push(api); if (api.endsWith('fzt-terminal')) throw new Error('HTTP 502'); }}); }
    finally { console.log = quiet; console.error = loud; }
    assert.deepEqual([pruned.length, failed, process.exitCode], [3, ['romaine-life/fzt-terminal'], 1]);
  } finally { process.env = old; process.exitCode = saved; }
});

// The batch end to end (ATT-55 M7): the deliver.yml input anvil dispatched for a prepared landing
// of a crate with two Rust apps among its users, and for a prepared set (MQ-13), each written by
// merge-queue's own test of it (batchflow_test.go, ANVIL_PT_FIXTURES), run through deliver.mjs's
// batch as the deliver job runs it: every draft published in its own repository, then each home PC
// asked once, one SSH request naming every release of the batch.
for (const name of ['cargo', 'set']) {
  test(`anvil's ${name} batch is published and delivered in one request to each PC`, async t => {
    const {batch: input} = JSON.parse(fs.readFileSync(new URL(`./fixtures/anvil-batch-${name}.json`, import.meta.url), 'utf8'));
    const {releases} = parseBatch(input);
    const drafts = Object.fromEntries(releases.map(({repository, tag}) => [repository, {tag_name: tag, body: draftBody(tag)}]));
    const forgejo = releasesOf(drafts), pcs = harness(t, {name});
    const saved = process.exitCode, old = {...process.env};
    const env = {GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', DEFAULT_BRANCH: 'main'};
    Object.assign(process.env, env);
    let result;
    try {
      process.exitCode = undefined;
      result = await batch({...env, ...identity, GITHUB_SERVER_URL: server, TOKEN: 'write-token', BATCH: input}, {
        publish: options => publishBatch({...options, fetch: forgejo.fetch, log: () => {}, prune: async () => {}, sync: async () => {}}),
        deliver: options => deliverReleases({...pcs.options, ...options, env: {...options.env, ...identity}}),
        log: () => {}, error: () => {}});
      assert.equal(process.exitCode, undefined);
    } finally { process.env = old; process.exitCode = saved; }
    assert.deepEqual([result.failed, result.failures], [false, []]);
    // Each draft published in its own repository.
    assert.deepEqual(forgejo.done.filter(call => call.startsWith('PATCH')), releases.map(({repository}) => `PATCH ${repository}`));
    // One request to each PC, the same for all, naming every release of the batch.
    const requests = pcs.calls.map(args => args.at(-1));
    assert.deepEqual(pcs.calls.map(dest).sort(), machines.map(pc => `${pc.user}@${pc.host ?? pc.name}`).sort());
    assert.equal(new Set(requests.map(text => text.split(' since ')[0])).size, 1, 'every PC is asked the same');
    assert.equal(requests[0].split(' since ')[0], releaseRequest(releases, 'x').split(' since ')[0]);
    assert.equal(fs.readdirSync(pcs.temp).length, 0, "the run's folder is removed");
  });
}

// Each PC's delivery for `pull-request change` (ORD-126): when it was asked and answered, its
// result, and the roles its hand-off's move moved, kept and failed.
test("each PC's delivery is recorded with its times, its result and its move's roles", async t => {
  const {logs, failures} = await attempt(t, {name: 'recorded', answers: {
    'nelson@nelsonpc': [[0, 'Started program ordos install (ordos moved from v0.1.35 to v0.1.36; the app installs itself; its move: moved 2 roles (kb, strip), kept 53)']],
    'nelsontreadmill@treadmill': [[0, "pending: ordos's hand-off to v0.1.36 didn't happen (ordos's installed command ordos install: didn't finish within 10m0s)"]],
  }});
  assert.deepEqual(failures, []);
  const line = logs.find(text => text.startsWith('DELIVERY_V1 '));
  assert.ok(line, 'a DELIVERY_V1 line');
  const {v, pcs} = JSON.parse(line.slice('DELIVERY_V1 '.length));
  assert.equal(v, 1);
  assert.deepEqual(pcs.map(pc => pc.pc).sort(), machines.map(pc => pc.name).sort());
  for (const pc of pcs) assert.ok(pc.start <= pc.end && pc.result === 'ok', pc.pc);
  const nelsonpc = pcs.find(pc => pc.pc === 'nelsonpc');
  assert.deepEqual(nelsonpc.handoffs.map(({at, ...rest}) => rest), [{program: 'ordos install', moved: ['kb', 'strip'], movedCount: 2, kept: 53, failed: []}]);
  assert.match(pcs.find(pc => pc.pc === 'treadmill').handoffs[0].pending, /^ordos's hand-off to v0\.1\.36 didn't happen/);
});
