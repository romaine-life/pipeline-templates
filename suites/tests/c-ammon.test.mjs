// The Ammon a C job builds with (c/ammon.mjs, ORD-926): the released one ix/ix's
// release/ammon.pin names, fetched through Artifact Keeper and kept per release, never built from
// source; and a release build only that Ammon made.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {zipSync} from 'fflate';
import {hash} from '../lib.mjs';
import {fingerprint} from '../fingerprints.mjs';
import {usesAmmon} from '../inputs.mjs';
import {ammonPinned, ammonRelease, checkBuiltBy, eventFirstFill, firstFillReasons, guardLines, homeEnv, installAmmon, machineDir, machineHome, machineHomeRelease, mintStoreToken, pruneAge, pruneFile, readClock, readReport, resolveAmmon, runnerCacheCap, setupAmmon, storeRole, storeTokenRelease, storeWriter, checkAllRelease, takesCheckAll, takesMachineHome, takesStoreToken, takesTestKey, tendHome, testKeyRelease, tick} from '../c/ammon.mjs';

const keeper = 'https://artifacts.home.romaine.life/general/snapshots/romaine-life/ammon/v1.2.0';
const zipOf = (name, files) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([file, data]) => [`${name}/${file}`, Buffer.from(data)]))));
const windowsZip = zipOf('ammon-v1.2.0-windows-x86_64', {'ammon.exe': 'MZ', 'ammon.pdb': 'pdb'});
const linuxZip = zipOf('ammon-v1.2.0-linux-x86_64', {ammon: '\x7fELF'});
const pinText = [
  '# romaine-life/ammon v1.2.0',
  'windows name ammon-v1.2.0-windows-x86_64', 'windows archive ammon-v1.2.0-windows-x86_64.zip',
  `windows url ${keeper}/ammon-v1.2.0-windows-x86_64.zip`, `windows sha256 ${hash(windowsZip)}`,
  'linux name ammon-v1.2.0-linux-x86_64', 'linux archive ammon-v1.2.0-linux-x86_64.zip',
  `linux url ${keeper}/ammon-v1.2.0-linux-x86_64.zip`, `linux sha256 ${hash(linuxZip)}`, '',
].join('\n');
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'c-ammon-'));

test('ammon.pin names a released Ammon for each OS, through Artifact Keeper', () => {
  assert.deepEqual(ammonRelease(pinText, 'win32'), {name: 'ammon-v1.2.0-windows-x86_64', archive: 'ammon-v1.2.0-windows-x86_64.zip', url: `${keeper}/ammon-v1.2.0-windows-x86_64.zip`, sha256: hash(windowsZip)});
  assert.equal(ammonRelease(pinText.replaceAll('\n', '\r\n'), 'linux').name, 'ammon-v1.2.0-linux-x86_64');
  assert.throws(() => ammonRelease(pinText.replace('linux name ammon-v1.2.0-linux-x86_64', 'linux name development'), 'linux'), /not a released Ammon/);
  assert.throws(() => ammonRelease(pinText.replace('windows name ammon-v1.2.0-windows-x86_64', 'windows name ammon-v1.2.0-linux-x86_64'), 'win32'), /not a released Ammon/);
  assert.throws(() => ammonRelease(pinText.replace('linux archive ammon-v1.2.0-linux-x86_64.zip', 'linux archive x.tar.gz'), 'linux'), /not ammon-v1\.2\.0-linux-x86_64\.zip/);
  assert.throws(() => ammonRelease(pinText.replace(`${keeper}/ammon-v1.2.0-linux`, 'https://forgejo.romaine.life/ammon-v1.2.0-linux'), 'linux'), /Artifact Keeper/);
  assert.throws(() => ammonRelease(pinText.replace(/linux sha256 \S+\n/, ''), 'linux'), /no linux sha256/);
  assert.deepEqual(ammonPinned(pinText), {windows: {name: 'ammon-v1.2.0-windows-x86_64', sha256: hash(windowsZip)}, linux: {name: 'ammon-v1.2.0-linux-x86_64', sha256: hash(linuxZip)}});
});

test("the pin is the checkout's own, else ix/ix's on its branch", async () => {
  const base = 'https://forgejo.test', asked = [];
  const get = async (url, options) => {
    asked.push(url);
    assert.equal(options.token, 't');
    if (url === `${base}/api/v1/repos/ix/ix/branches/main`) return {commit: {id: 'a'.repeat(40)}};
    if (url === `${base}/api/v1/repos/ix/ix/raw/release/ammon.pin?ref=${'a'.repeat(40)}`) return pinText;
    return null;
  };
  const elsewhere = temp(), root = temp();
  try {
    assert.deepEqual(await resolveAmmon({cwd: elsewhere, token: 't', get, base}), {from: 'ix/ix', sha: 'a'.repeat(40), text: pinText});
    assert.deepEqual(await resolveAmmon({cwd: elsewhere, sha: 'b'.repeat(40), token: 't', get, base}).catch(error => error.message), `ix/ix at bbbbbbbbbbbb has no release/ammon.pin, the Ammon every C build uses`);
    fs.mkdirSync(path.join(root, 'release'));
    fs.writeFileSync(path.join(root, 'release', 'ammon.pin'), 'own');
    asked.length = 0;
    assert.deepEqual(await resolveAmmon({cwd: root, token: 't', get, base}), {from: 'checkout', sha: null, text: 'own'});
    assert.deepEqual(asked, []);
    await assert.rejects(resolveAmmon({cwd: elsewhere, token: 't', get: async () => null, base}), /ix\/ix has no branch main/);
  } finally {
    fs.rmSync(elsewhere, {recursive: true, force: true});
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('the pinned Ammon is fetched once, checked by SHA-256, and kept per release', async () => {
  const root = temp();
  let fetches = 0;
  const fetch = async url => { fetches++; return new Response(url.endsWith('windows-x86_64.zip') ? windowsZip : linuxZip); };
  try {
    for (const platform of ['win32', 'linux']) {
      const pin = ammonRelease(pinText, platform), program = platform === 'win32' ? 'ammon.exe' : 'ammon';
      const first = await installAmmon(pin, {root, fetch, platform});
      assert.deepEqual(first, {ammon: path.join(root, pin.name, program), fetched: true});
      assert.equal(fs.readFileSync(first.ammon, 'utf8'), platform === 'win32' ? 'MZ' : '\x7fELF');
      assert.deepEqual(await installAmmon(pin, {root, fetch, platform}), {ammon: first.ammon, fetched: false});
    }
    assert.equal(fetches, 2);
    assert.deepEqual(fs.readdirSync(root).sort(), ['ammon-v1.2.0-linux-x86_64', 'ammon-v1.2.0-windows-x86_64']);
    // Bytes that aren't the pin's are refused, and nothing is kept.
    const wrong = {...ammonRelease(pinText, 'linux'), name: 'ammon-v1.2.1-linux-x86_64'};
    await assert.rejects(installAmmon(wrong, {root, fetch: async () => new Response('other'), platform: 'linux'}), /not the pinned/);
    // A zip with a file outside its folder is refused.
    const stray = Buffer.from(zipSync({'elsewhere/ammon': Buffer.from('x')}));
    await assert.rejects(installAmmon({...wrong, sha256: hash(stray)}, {root, fetch: async () => new Response(stray), platform: 'linux'}), /outside its folder/);
    assert.deepEqual(fs.readdirSync(root).sort(), ['ammon-v1.2.0-linux-x86_64', 'ammon-v1.2.0-windows-x86_64']);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('a release build is refused unless its report names the pinned Ammon', () => {
  const {summary} = readReport('{"summary":true,"ok":true,"steps":3,"hits":0,"ran":3,"failed":0,"ms":1,"key_ms":0,"ammon":"ammon-v1.2.0-linux-x86_64","program_key":"k"}\n');
  assert.equal(summary.ammon, 'ammon-v1.2.0-linux-x86_64');
  checkBuiltBy(summary, 'ammon-v1.2.0-linux-x86_64');
  assert.throws(() => checkBuiltBy(summary, 'ammon-v1.2.1-linux-x86_64'), /names the Ammon ammon-v1\.2\.0-linux-x86_64, not the pinned ammon-v1\.2\.1/);
  assert.throws(() => checkBuiltBy({...summary, ammon: 'development'}, 'ammon-v1.2.0-linux-x86_64'), /a development Ammon/);
  assert.throws(() => checkBuiltBy({ok: true}, 'ammon-v1.2.0-linux-x86_64'), /names no Ammon/);
});

test("the pinned Ammon is in the C checks' fingerprints and a C release's", async () => {
  const suite = 'c'.repeat(40), at = (check, ammon) => fingerprint(check, 'ubuntu-latest', {suites: ['c', 'release'], release: {toolchains: ['c']}}, suite, [], 'ix/platform', [], [], ammon);
  const pinned = ammonPinned(pinText), moved = {...pinned, linux: {...pinned.linux, sha256: 'f'.repeat(64)}};
  for (const check of ['c.test', 'release.package']) {
    const none = await at(check, null), one = await at(check, pinned);
    assert.notEqual(one, none);
    assert.notEqual(await at(check, moved), one);
    assert.equal(await at(check, pinned), one);
  }
  assert.equal(usesAmmon('c', {}), true);
  assert.equal(usesAmmon('release', {release: {toolchains: ['c']}}), true);
  assert.equal(usesAmmon('release', {release: {toolchains: ['rust']}}), false);
  assert.equal(usesAmmon('go', {}), false);
});

test("a runner's Ammon cache has no size cap; only what a day of activity didn't use is pruned (ORD-1072)", () => {
  assert.equal(runnerCacheCap, 'none');
  const hour = 3600 * 1000, day = 24 * hour;
  // Builds an hour apart or closer are activity; a longer gap is an idle spell, kept on the clock.
  let clock = tick({last: 0, pruned: 0, gaps: []}, 0, 10);
  clock = tick(clock, 10 + hour / 2, 20 + hour);
  assert.deepEqual(clock.gaps, []);
  clock = tick(clock, 20 + hour + 2 * day, 30 + hour + 2 * day);
  assert.deepEqual(clock.gaps, [[20 + hour, 20 + hour + 2 * day]]);
  // After a two-day quiet spell, an entry used just before it is still within a day of activity.
  assert.equal(pruneAge(clock, 30 + hour + 2 * day).age, day + 2 * day);
  // A spell more than a day of activity back is out of reach, and leaves the clock.
  assert.deepEqual(pruneAge(clock, 20 + hour + 5 * day), {age: day, gaps: []});
  // tendHome: the clock is written in the home, and the prune runs once an hour with the age.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'c-ammon-home-')), ran = [];
  try {
    const prune = (program, args, options) => { ran.push({program, args, home: options.env.AMMON_HOME}); return {status: 0, stdout: 'ammon cache prune: removed 0 entries'}; };
    assert.deepEqual(tendHome('ammon', home, {start: 5 * day, end: 5 * day + 1000, prune, log: () => {}}), {age: day, pruned: true});
    assert.deepEqual(ran, [{program: 'ammon', args: ['cache', 'prune', '--older-than', '86400s'], home}]);
    assert.equal(tendHome('ammon', home, {start: 5 * day + 2000, end: 5 * day + hour / 2, prune, log: () => {}}).pruned, false);
    assert.equal(ran.length, 1);
    assert.equal(readClock(home).last, 5 * day + hour / 2);
    assert.ok(fs.existsSync(path.join(home, pruneFile)));
    // A prune that fails is reported, never thrown.
    const said = [];
    tendHome('ammon', home, {start: 6 * day, end: 6 * day, prune: () => ({status: 2, stderr: 'no'}), log: line => said.push(line)});
    assert.match(said[0], /exited 2: no/);
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
  assert.equal(tendHome('ammon', path.join(os.tmpdir(), 'no-such-ammon-home-1072')), null);
});

test('an Ammon from testKeyRelease on takes --test-key; an older one, or an unreadable name, does not (ORD-1072)', () => {
  const named = tag => ({name: `ammon-${tag}-linux-x86_64`});
  assert.equal(takesTestKey(named(testKeyRelease)), true);
  assert.equal(takesTestKey(named('v0.1.1')), false);
  assert.equal(takesTestKey(named('v0.2.0')), true);
  assert.equal(takesTestKey(named('v1.0.0')), true);
  assert.equal(takesTestKey({name: 'ammon-v0.10.0-windows-x86_64'}), true);
  assert.equal(takesTestKey({name: 'ammon-dev-linux-x86_64'}), false);
  assert.equal(takesTestKey(null), false);
});

test('an Ammon from checkAllRelease on checks every world component; v0.1.11, the last before it, does not (ORD-1148)', () => {
  const named = tag => ({name: `ammon-${tag}-windows-x86_64`});
  assert.equal(takesCheckAll(named(checkAllRelease)), true);
  assert.equal(takesCheckAll(named('v0.1.11')), false);
  assert.equal(takesCheckAll(named('v0.2.0')), true);
  assert.equal(takesCheckAll({name: 'ammon-dev-linux-x86_64'}), false);
  assert.equal(takesCheckAll(null), false);
});

test("the house build cache: an Ammon from storeTokenRelease on writes it; an older one doesn't (ORD-1075)", () => {
  const named = tag => ({name: `ammon-${tag}-windows-x86_64`});
  assert.equal(storeTokenRelease, 'v0.1.2');
  assert.equal(takesStoreToken(named('v0.1.2')), true);
  assert.equal(takesStoreToken(named('v0.1.10')), true);
  assert.equal(takesStoreToken(named('v0.1.1')), false);
  assert.equal(takesStoreToken({name: 'ammon-dev-linux-x86_64'}), false);
  assert.equal(takesStoreToken(null), false);
});

test("a pull request's job writes as ammon-store-pr, every other as ammon-store (ORD-1075)", () => {
  assert.equal(storeRole({GITHUB_EVENT_NAME: 'pull_request'}), 'ammon-store-pr');
  assert.equal(storeRole({GITHUB_EVENT_NAME: 'push'}), 'ammon-store');
  assert.equal(storeRole({GITHUB_EVENT_NAME: 'workflow_dispatch'}), 'ammon-store');
  assert.equal(storeRole({}), 'ammon-store');
});

test("the store's token: signed in as the job's role, read, and the sign-in given back (ORD-1075)", async () => {
  const calls = [];
  const call = async (url, {method = 'GET', token, body}) => {
    calls.push({url: url.replace('https://bao.home.romaine.life', ''), method, token, body});
    if (url.endsWith('/login')) return {auth: {client_token: 'signed-in'}};
    if (url.endsWith('/identity/oidc/token/ammon-store')) return {data: {token: 'the-store-token'}};
    return null;
  };
  const token = async (aud, env) => `jwt-for-${aud}-${env.GITHUB_EVENT_NAME}`;
  assert.equal(await mintStoreToken({env: {GITHUB_EVENT_NAME: 'pull_request'}, call, token}), 'the-store-token');
  assert.deepEqual(calls, [
    {url: '/v1/auth/forgejo/login', method: 'POST', token: undefined, body: {role: 'ammon-store-pr', jwt: 'jwt-for-openbao-pull_request'}},
    {url: '/v1/identity/oidc/token/ammon-store', method: 'GET', token: 'signed-in', body: undefined},
    {url: '/v1/auth/token/revoke-self', method: 'POST', token: 'signed-in', body: undefined},
  ]);
});

test("a writer hands Ammon --store-token, renews the file while Ammon runs, and removes it after (ORD-1075)", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'store-writer-'));
  try {
    const env = {ACTIONS_ID_TOKEN_REQUEST_URL: 'https://forgejo.example/token?x', RUNNER_TEMP: temp};
    const release = {name: 'ammon-v0.1.2-linux-x86_64'};
    let minted = 0;
    const mint = async () => `token-${++minted}`;
    const writer = await storeWriter(release, {env, mint, log: () => {}, every: 20});
    assert.equal(writer.args[0], '--store-token');
    const file = writer.args[1];
    assert.equal(fs.readFileSync(file, 'utf8'), 'token-1');
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.ok(minted >= 2, `renewed ${minted - 1} times`);
    assert.equal(fs.readFileSync(file, 'utf8'), `token-${minted}`);
    writer.stop();
    assert.equal(fs.existsSync(path.dirname(file)), false);
    const after = minted;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(minted, after, 'no renewal after stop');
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
});

test("a job that can't write builds without --store-token, and a refused sign-in is said once (ORD-1075)", async () => {
  const env = {ACTIONS_ID_TOKEN_REQUEST_URL: 'https://forgejo.example/token?x'};
  const never = async () => { throw new Error('minted'); };
  assert.deepEqual((await storeWriter({name: 'ammon-v0.1.1-linux-x86_64'}, {env, mint: never})).args, []);
  assert.deepEqual((await storeWriter({name: 'ammon-v0.1.2-linux-x86_64'}, {env: {}, mint: never})).args, []);
  const said = [];
  const refused = await storeWriter({name: 'ammon-v0.1.2-linux-x86_64'}, {env, log: line => said.push(line), mint: async () => { throw new Error('OpenBao sign-in as ammon-store: HTTP 400'); }});
  assert.deepEqual(refused.args, []);
  assert.deepEqual(said, ['Not writing the house build cache: OpenBao sign-in as ammon-store: HTTP 400']);
});

test("the cold guard's lines: refused steps are read apart from steps, and First-fill only logs", () => {
  const report = [
    '{"kind":"compile","label":"ix/a, unity of 2 files [test-address]","ms":1,"hit":true,"exit":0}',
    '{"kind":"cold","label":"ix/b, unity of 1 files [test-address]","why":"unchanged since it was last built here, but the cache lost it"}',
    '{"summary":true,"ok":false,"steps":2,"hits":1,"ran":0,"failed":0,"ms":1,"key_ms":0,"explained":0,"refused":1}',
  ].join('\n');
  const read = readReport(report);
  assert.equal(read.steps.length, 1);
  assert.deepEqual(read.cold, [{label: 'ix/b, unity of 1 files [test-address]', why: 'unchanged since it was last built here, but the cache lost it'}]);
  assert.equal(read.summary.refused, 1);
  assert.equal(read.summary.explained, 0);
  const reasons = firstFillReasons('Moves the toolchain.\n\nFirst-fill: the toolchain pin moves\n  first-fill:   a new component  \nnot First-fill: this');
  assert.deepEqual(reasons, ['the toolchain pin moves', 'a new component']);
  const lines = guardLines(read, reasons).join('\n');
  assert.match(lines, /0 misses with a cause it saw; 1 refused/);
  assert.match(lines, /refused ix\/b, unity of 1 files \[test-address\]: unchanged since/);
  assert.match(lines, /First-fill, as given \(only logged; the guard decides, kb run-build\): the toolchain pin moves; a new component/);
  assert.match(lines, /::error title=Cold cache::Ammon refused 1 step with no cause/);
  // A warm run says what it explained and raises nothing; an Ammon before the guard says nothing.
  const warm = guardLines(readReport('{"summary":true,"ok":true,"steps":5,"hits":3,"ran":2,"failed":0,"ms":1,"key_ms":0,"explained":2,"refused":0}\n'));
  assert.deepEqual(warm, ['the cold guard: 2 misses with a cause it saw; 0 refused']);
  assert.deepEqual(guardLines(readReport('{"summary":true,"ok":true,"steps":5,"hits":5,"ran":0,"failed":0,"ms":1,"key_ms":0}\n')), []);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c-first-fill-')), event = path.join(root, 'event.json');
  try {
    fs.writeFileSync(event, JSON.stringify({pull_request: {body: 'First-fill: a new library'}}));
    assert.deepEqual(eventFirstFill({GITHUB_EVENT_PATH: event}), ['a new library']);
    fs.writeFileSync(event, JSON.stringify({ref: 'refs/heads/main'}));
    assert.deepEqual(eventFirstFill({GITHUB_EVENT_PATH: event}), []);
    assert.deepEqual(eventFirstFill({}), []);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test("an Ammon from machineHomeRelease on reads the machine's home; an older one gets AMMON_HOME (ORD-1136, ORD-1144)", async () => {
  const named = tag => ({name: `ammon-${tag}-linux-x86_64`});
  assert.equal(machineHomeRelease, 'v0.1.9');
  assert.equal(takesMachineHome(named('v0.1.8')), false);
  assert.equal(takesMachineHome(named('v0.1.9')), true);
  assert.equal(takesMachineHome(named('v0.1.11')), true);
  assert.deepEqual(homeEnv(named('v0.1.8'), '/k/ammon'), {AMMON_HOME: '/k/ammon'});
  assert.deepEqual(homeEnv(named('v0.1.11'), '/var/cache/ammon'), {});

  assert.equal(machineDir('linux'), '/etc/ammon');
  assert.equal(machineDir('win32', {ProgramData: 'C:\\ProgramData'}), 'C:\\ProgramData\\ammon');
  const files = {'/etc/ammon/home': '# the runner\'s home\n\n  /var/cache/ammon  \n', 'C:\\ProgramData\\ammon\\home': 'D:\\agents\\ammon\r\n'};
  const read = file => { if (!(file in files)) throw Object.assign(new Error('no such file'), {code: 'ENOENT'}); return files[file]; };
  assert.equal(machineHome({platform: 'linux', read}), '/var/cache/ammon');
  assert.equal(machineHome({platform: 'win32', env: {ProgramData: 'C:\\ProgramData'}, read}), 'D:\\agents\\ammon');
  assert.throws(() => machineHome({platform: 'win32', env: {ProgramData: 'E:\\none'}, read}), /names no Ammon home \(E:\\none\\ammon\\home: ENOENT\)/);
  assert.throws(() => machineHome({platform: 'linux', read: () => '# only a comment\n'}), /names no folder/);

  // setupAmmon: the machine's home for a new Ammon, the given one for an older; neither home is
  // asked of the other.
  const pin = tag => ['windows', 'linux'].map(os => [
    `${os} name ammon-${tag}-${os}-x86_64`, `${os} archive ammon-${tag}-${os}-x86_64.zip`,
    `${os} url https://artifacts.home.romaine.life/general/snapshots/romaine-life/ammon/${tag}/ammon-${tag}-${os}-x86_64.zip`,
    `${os} sha256 ${'a'.repeat(64)}`].join('\n')).join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c-ammon-home-'));
  try {
    for (const [tag, expect] of [['v0.1.11', 'machine'], ['v0.1.8', 'own']]) {
      const asked = [];
      const program = path.join(dir, 'no-ammon');
      const setup = setupAmmon({resolve: async () => ({from: 'checkout', sha: null, text: pin(tag)}), install: async () => ({ammon: program, fetched: false}),
        home: () => { asked.push('own'); return path.join(dir, 'own'); }, machine: () => { asked.push('machine'); return path.join(dir, 'machine'); }, log: () => {}});
      // It stops at the toolchain's pin (no Ammon to ask), after choosing the home.
      await assert.rejects(setup);
      assert.deepEqual(asked, [expect]);
    }
    // The toolchain: in the home it takes; for an older Ammon, in the machine's home too when the
    // runner names one (a newer Ammon's tests read it), and not when it names none or the same.
    const toolchainPin = () => ({name: 'LLVM-1', archive: 'a', url: 'u', sha256: 'b'.repeat(64)});
    const own = path.join(dir, 'own'), machineDir_ = path.join(dir, 'machine');
    for (const [tag, machine, expect] of [
      ['v0.1.11', () => machineDir_, [machineDir_]],
      ['v0.1.8', () => machineDir_, [own, machineDir_]],
      ['v0.1.8', () => { throw new Error('this runner names no Ammon home'); }, [own]],
      ['v0.1.8', () => own, [own]]]) {
      const installed = [];
      const setup = await setupAmmon({resolve: async () => ({from: 'checkout', sha: null, text: pin(tag)}), install: async () => ({ammon: path.join(dir, 'no-ammon'), fetched: false}),
        home: () => own, machine, toolchainPin, installTools: async (home, p) => { installed.push(home); return {dir: path.join(home, 'toolchain', p.name), fetched: false, libclang: null}; }, log: () => {}});
      assert.deepEqual(installed, expect, `${tag}: ${expect.join(', ')}`);
      assert.equal(setup.home, expect[0]);
    }
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
