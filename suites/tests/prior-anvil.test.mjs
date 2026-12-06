import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {zipSync} from 'fflate';
import {commitTrailer, download, findAll, findAnvil, prebuiltName, prebuiltSource} from '../release/prior-build.mjs';

const head = 'b'.repeat(40), source = {repo: 'o/lib', head};
const linux = {id: 'go', toolchain: 'go', runner: 'ubuntu-latest'}, windows = {id: 'go-windows-amd64-c-shared', toolchain: 'go', runner: 'windows-latest'};
const now = Date.parse('2026-12-01T12:00:00Z'), later = '2026-12-04T12:00:00Z', quiet = () => {};
const attest = (over = {}) => JSON.stringify({content: 'CI_PREBUILT_V1 ' + JSON.stringify({repo: 'o/app', commit: 'c'.repeat(40), tag: 'v0.3.7', fingerprint: 'f', parts: ['go'], plan: 'p1', ...over})}) + '\n';
const jobs = (run, over = {}) => [{id: run * 10, name: 'plan', attempt: 1, status: over.plan ?? 'success'}, {id: run * 10 + 1, name: 'build-linux', status: over.linux ?? 'success'}, ...(over.windows ? [{id: run * 10 + 2, name: 'build-windows', status: over.windows}] : [])];
const kept = (run, parts = ['go'], repo = 'o/app', expires = later) => parts.map((part, i) => ({id: run * 100 + i, name: prebuiltName(repo, part), expired: false, expires_at: expires}));

// The library's repository on Forgejo, read with the read token: its release/group.yml runs at
// head (8 older, 9 newer), and another workflow's run at head that must be ignored.
function library({jobs: byRun = {}, artifacts = {}, logs = {}, runs, files = []} = {}) {
  const url = 'https://forgejo.test/api/v1/repos/o/lib', calls = [];
  const get = async (address, {text} = {}) => {
    calls.push(address);
    const route = address.slice(url.length);
    if (route.startsWith('/actions/runs?')) {
      assert.equal(new URL(address).searchParams.get('head_sha'), head);
      return {workflow_runs: runs ?? [dispatched(8), dispatched(9), dispatched(7, {workflow_id: 'go/group.yml'})]};
    }
    if (route.startsWith('/contents/')) { assert.equal(new URL(address).searchParams.get('ref'), head); return files.includes(route.slice('/contents/'.length).split('?')[0]) ? {type: 'file'} : null; }
    let m = route.match(/^\/actions\/runs\/(\d+)\/jobs$/); if (m) return byRun[m[1]] || [];
    m = route.match(/^\/actions\/runs\/(\d+)\/artifacts$/); if (m) return artifacts[m[1]] || [];
    m = route.match(/^\/actions\/jobs\/(\d+)\/logs/); if (m) { assert.ok(text); assert.match(address, /q=CI_PREBUILT_V1/); return logs[m[1]] || ''; }
    throw new Error(`unexpected ${address}`);
  };
  return {get, calls};
}
// A release/group.yml run anvil dispatched at head, as Forgejo's API lists it: its event is empty,
// since Forgejo names no webhook event for a dispatch (modules/webhook/type.go Event), and the
// dispatch is its trigger_event.
const dispatched = (id, over = {}) => ({id, workflow_id: 'release/group.yml', commit_sha: head, event: '', trigger_event: 'workflow_dispatch', trigger_user: {login: 'merge-queue'}, ...over});
// anvil's plan p1: o/lib at head, with o/app prebuilt at v0.3.7.
const anvilPlan = (over = {}) => ({version: 1, id: 'p1', repo: 'o/lib', head, members: [{repo: 'o/app', prebuild: true, tag: 'v0.3.7'}, {repo: 'o/mod', prebuild: false}], ...over});
const plans = (over = {}) => async id => { assert.equal(id, 'p1'); return Buffer.from(JSON.stringify(anvilPlan(over))); };
const find = (f, over = {}) => findAnvil({source, fingerprint: 'f', parts: [linux], version: 'v0.3.7', repository: 'o/app', server: 'https://forgejo.test', token: 'read', get: f.get, readPlan: plans(), now, probe: async () => true, log: quiet, ...over});

test("a release takes the newest prebuild run whose plan job attested this repository, tag, fingerprint and parts", async () => {
  const f = library({jobs: {8: jobs(8), 9: jobs(9)}, artifacts: {8: kept(8), 9: kept(9)}, logs: {80: attest(), 90: attest({fingerprint: 'other'})}});
  const found = await find(f);
  assert.deepEqual([found.run, found.repo, found.artifacts[0].id], [8, 'o/lib', 800]);
  // Newest first: run 9 is read before 8.
  assert.ok(f.calls.indexOf('https://forgejo.test/api/v1/repos/o/lib/actions/runs/9/jobs') < f.calls.indexOf('https://forgejo.test/api/v1/repos/o/lib/actions/runs/8/jobs'));
  // A Windows part needs the Windows build job too.
  const both = library({jobs: {9: jobs(9, {windows: 'success'})}, artifacts: {9: kept(9, ['go', windows.id])}, logs: {90: attest({parts: [windows.id, 'go']})}});
  assert.equal((await find(both, {parts: [linux, windows]})).run, 9);
});

test('a release builds when no prebuild run proves it', async () => {
  const refused = async (setup, why, over = {}) => assert.equal(await find(library({runs: [dispatched(9)], ...setup}), over), null, why);
  const good = {jobs: {9: jobs(9)}, artifacts: {9: kept(9)}, logs: {90: attest()}};
  await refused({...good, jobs: {9: jobs(9, {plan: 'failure'})}}, 'its plan job failed');
  await refused({...good, jobs: {9: jobs(9, {linux: 'failure'})}}, 'its build job failed');
  await refused({...good, jobs: {9: jobs(9)}}, 'the Windows build job never ran', {parts: [linux, windows]});
  await refused({...good, artifacts: {9: kept(9, ['go'], 'o/app', '2026-12-01T12:30:00Z')}}, 'its files expire within the hour');
  await refused({...good, artifacts: {9: kept(9, ['go'], 'o/other')}}, "another app's files");
  await refused({...good, artifacts: {9: [{...kept(9)[0], expired: true}]}}, 'its files expired');
  await refused({...good, logs: {90: attest({repo: 'o/other'})}}, 'attested for another repository');
  await refused({...good, logs: {90: attest({tag: 'v0.3.8'})}}, 'attested at another tag');
  await refused({...good, logs: {90: attest({fingerprint: 'g'})}}, 'another fingerprint');
  await refused({...good, logs: {90: attest({parts: ['go', 'rust-x']})}}, 'other parts');
  await refused({...good, logs: {91: attest()}}, "a build job's log, which runs the members' code");
  await refused({...good, logs: {90: JSON.stringify({content: 'CI_PREBUILT_V1 {'}) + '\n'}}, 'a line that is no proof');
  await refused({...good, runs: [dispatched(9, {commit_sha: 'c'.repeat(40)})]}, 'a run at another head');
  await refused({...good, runs: [dispatched(9, {workflow_id: 'go/group.yml'})]}, "the go group's run");
  // Only a run anvil dispatched: merge-queue's workflow_dispatch.
  await refused({...good, runs: [dispatched(9, {trigger_user: {login: 'nelson'}})]}, 'a run someone else dispatched');
  await refused({...good, runs: [dispatched(9, {trigger_user: null})]}, 'a run with no trigger user');
  await refused({...good, runs: [dispatched(9, {event: 'push', trigger_event: 'push'})]}, 'a push run of a workflow named release/group.yml');
  await refused({...good, runs: [dispatched(9, {event: 'pull_request', trigger_event: 'workflow_dispatch'})]}, 'a pull request run claiming a dispatch');
  // A library whose head holds a workflow of its own that would run as release/group.yml.
  for (const file of ['.forgejo/workflows/release/group.yml', '.gitea/workflows/release/group.yml', '.github/workflows/release/group.yml']) await refused({...good, files: [file]}, `the library holds ${file}`);
  // The attested plan must be anvil's, for the trailer's library and head, with this app prebuilt at this tag.
  await refused(good, 'a plan for another library', {readPlan: plans({repo: 'o/other'})});
  await refused(good, 'a plan at another head', {readPlan: plans({head: 'c'.repeat(40)})});
  await refused(good, 'a plan without this app prebuilt', {readPlan: plans({members: [{repo: 'o/app', prebuild: false}]})});
  await refused(good, 'a plan with this app at another tag', {readPlan: plans({members: [{repo: 'o/app', prebuild: true, tag: 'v0.3.8'}]})});
  await refused(good, 'a plan that calls itself something else', {readPlan: plans({id: 'p2'})});
  await refused(good, 'a plan anvil no longer serves', {readPlan: async () => { throw new Error('HTTP 410'); }});
  await refused({...good, logs: {90: attest({plan: undefined})}}, 'an attestation naming no plan');
  await refused(good, 'a part on a runner the prebuild has none for', {parts: [{...linux, runner: 'macos-latest'}]});
  // No trailer, or no read token: nothing is read at all.
  const untouched = library();
  assert.equal(await find(untouched, {source: null}), null);
  assert.equal(await find(untouched, {token: ''}), null);
  assert.deepEqual(untouched.calls, []);
  // Files the read token can't download fail the lookup, which the release takes as building.
  await assert.rejects(find(library(good), {probe: async () => false}), /can't be downloaded/);
});

test('a dispatch is taken whether Forgejo lists its event empty, as it does, or named, as GitHub does', async () => {
  const good = {runs: [dispatched(9)], jobs: {9: jobs(9)}, artifacts: {9: kept(9)}, logs: {90: attest()}};
  assert.equal((await find(library(good))).run, 9);
  assert.equal((await find(library({...good, runs: [dispatched(9, {event: 'workflow_dispatch'})]}))).run, 9);
});

test('a miss says, for each prebuild run, why it was refused, and on another fingerprint which inputs differ', async () => {
  const miss = async (setup, over = {}) => { const logs = []; assert.equal(await find(library({runs: [dispatched(9)], ...setup}), {log: line => logs.push(line), ...over}), null); return logs.join('\n'); };
  const good = {jobs: {9: jobs(9)}, artifacts: {9: kept(9)}, logs: {90: attest()}};
  const said = (text, pattern) => { assert.match(text, /No prebuild run at o\/lib@bbbbbbbbbbbb built these exact inputs as this release; building/); assert.match(text, pattern); };
  said(await miss({...good, runs: [dispatched(9, {event: 'push', trigger_event: 'push'})]}), /run 9: not a dispatch \(event "push", trigger_event "push"\)/);
  said(await miss({...good, runs: [dispatched(9, {trigger_user: {login: 'nelson'}})]}), /run 9: dispatched by nelson, not merge-queue/);
  said(await miss({...good, jobs: {9: jobs(9, {linux: 'failure'})}}), /run 9: build-linux failure/);
  said(await miss({...good, artifacts: {9: []}}), /run 9: keeps no prebuilt-o\.app-go for an hour more/);
  said(await miss({...good, logs: {90: attest({repo: 'o/other'})}}), /run 9: its plan job attests no build of o\/app/);
  said(await miss({...good, logs: {90: attest({tag: 'v0.3.8'})}}), /run 9: its plan job attests o\/app at v0\.3\.8, not v0\.3\.7/);
  // Another fingerprint: the inputs whose digests differ, named.
  const inputs = {files: 'aaa', suite: 'bbb', stamp: 'ccc', topics: 'ddd'};
  said(await miss({...good, logs: {90: attest({fingerprint: 'g', inputs: {...inputs, files: 'zzz', topics: 'yyy'}})}}, {inputs}), /run 9: its plan job attests fingerprint g, not this release's f: the inputs that differ are files, topics/);
  said(await miss({...good, logs: {90: attest({fingerprint: 'g'})}}, {inputs}), /run 9: its plan job attests fingerprint g, not this release's f, and names no inputs to compare/);
  said(await miss(good, {readPlan: async () => { throw new Error('HTTP 410'); }}), /run 9: plan p1 can't be read from anvil \(HTTP 410\)/);
  said(await miss(good, {readPlan: plans({members: [{repo: 'o/app', prebuild: true, tag: 'v0.3.8'}]})}), /run 9: plan p1 doesn't prebuild o\/app at v0\.3\.7 for o\/lib@bbbbbbbbbbbb/);
});

test('the trailer names one library repository and head, or nothing', () => {
  assert.deepEqual(prebuiltSource(`o/lib@${head}\n`), source);
  assert.deepEqual(prebuiltSource(`romaine-life/logline@${'d'.repeat(64)}`), {repo: 'romaine-life/logline', head: 'd'.repeat(64)});
  for (const value of ['', `o/lib@${head}\no/lib@${head}`, `o/lib@${head.slice(1)}`, `lib@${head}`, `o/lib ${head}`, `o/lib@${head.toUpperCase()}`]) assert.equal(prebuiltSource(value), null, value);
  // From a commit's own trailers, as the reserve job reads its checkout's HEAD.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailer-'));
  try {
    const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=anvil', '-c', 'user.email=anvil@example.invalid', ...args], {cwd: dir, encoding: 'utf8'}); assert.equal(r.status, 0, r.stderr); return r.stdout; };
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', `Take o/lib v0.4.1\n\nAnvil-Prebuilt: o/lib@${head}\n`);
    const from = process.cwd();
    process.chdir(dir);
    try {
      assert.deepEqual(commitTrailer(), source);
      git('commit', '-q', '--allow-empty', '-m', `Mentions Anvil-Prebuilt: o/lib@${head} in its body only`);
      assert.equal(commitTrailer(), null);
    } finally { process.chdir(from); }
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test("the merged pull request's build comes first, then the landing's prebuild, and a failed lookup builds", async () => {
  const cfg = {topics: ['release-go', 'app'], release: {toolchains: ['go'], app: true}}, plan = {matrix: {include: [linux]}, local: true, external: [], app: true, image: ''};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'find-all-'));
  const from = process.cwd();
  try {
    spawnSync('git', ['init', '-q'], {cwd: dir});
    spawnSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x'], {cwd: dir});
    process.chdir(dir);
    const seen = [], logs = [];
    const all = over => findAll({cfg, plan, version: 'v0.3.7', source, token: 'read', log: line => logs.push(line), find: async () => { seen.push('pull'); return over.pull; }, findPrebuilt: async args => { seen.push('anvil'); assert.deepEqual([args.source, args.parts, args.token], [source, [linux], 'read']); if (over.throws) throw new Error('down'); return over.anvil; }, ...over.extra});
    assert.deepEqual(await all({pull: {run: 5}}), {local: 5, repo: '', external: ''});
    assert.deepEqual(seen.splice(0), ['pull']);
    assert.deepEqual(await all({pull: null, anvil: {run: 9, repo: 'o/lib'}}), {local: 9, repo: 'o/lib', external: ''});
    assert.deepEqual(seen.splice(0), ['pull', 'anvil']);
    // The release says its fingerprint and its inputs' digests, and the prebuild lookup gets the digests.
    assert.match(logs.join('\n'), /This release's build fingerprint is [0-9a-f]{64} \(v0\.3\.7; its inputs' digests \{"files":"[0-9a-f]{12}"/);
    let given;
    await all({pull: null, extra: {findPrebuilt: async args => { given = args.inputs; return null; }}});
    assert.deepEqual(Object.keys(given), ['files', 'parts', 'patterns', 'repository', 'settings', 'stamp', 'suite', 'topics', 'version']);
    seen.splice(0);
    assert.deepEqual(await all({pull: null, throws: true}), {local: '', repo: '', external: ''});
    assert.match(logs.at(-1), /landing's prebuild failed, so the release builds: down/);
    // A commit with no trailer never looks for a prebuild.
    seen.splice(0);
    assert.deepEqual(await findAll({cfg, plan, version: 'v0.3.7', source: null, log: quiet, find: async () => null, findPrebuilt: async () => { throw new Error('looked'); }}), {local: '', repo: '', external: ''});
    // A commit a world batch landed looks for the batch's build last (PIPT-114), and only then.
    const world = {root: 'o/app', batch: 20};
    const worldAll = over => findAll({cfg, plan, version: 'v0.3.7', source: null, world, token: 'read', log: line => logs.push(line), find: async () => { seen.push('pull'); return over.pull ?? null; },
      findPrebuilt: async () => { throw new Error('no trailer'); }, findWorld: async args => { seen.push('world'); assert.deepEqual([args.source, args.parts, args.version, args.token], [world, ['go'], 'v0.3.7', 'read']); if (over.throws) throw new Error('down'); return over.world; }});
    seen.splice(0);
    assert.deepEqual(await worldAll({world: {run: 169, repo: 'o/app'}}), {local: 169, repo: 'o/app', external: ''});
    assert.deepEqual(seen.splice(0), ['pull', 'world']);
    assert.deepEqual(await worldAll({pull: {run: 5}}), {local: 5, repo: '', external: ''});
    assert.deepEqual(seen.splice(0), ['pull']);
    assert.deepEqual(await worldAll({throws: true}), {local: '', repo: '', external: ''});
    assert.match(logs.at(-1), /world batch's build failed, so the release builds: down/);
  } finally { process.chdir(from); fs.rmSync(dir, {recursive: true, force: true}); }
});

test("a prebuild run's files come from the library's repository with the read token, under the app's names", async () => {
  const cwd = process.cwd(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-download-'));
  const original = globalThis.fetch, url = 'https://forgejo.test/api/v1/repos/o/lib';
  globalThis.fetch = async (address, options) => {
    assert.equal(options.headers.Authorization, 'token read');
    assert.equal(address, `${url}/actions/artifacts/900/zip`);
    return {ok: true, status: 200, arrayBuffer: async () => zipSync({'app-windows-amd64.exe': new TextEncoder().encode('exe')}).buffer};
  };
  try {
    process.chdir(dir);
    const get = async address => { assert.equal(address, `${url}/actions/runs/9/artifacts`); return [{id: 800, name: prebuiltName('o/other', 'go'), expired: false}, {id: 900, name: prebuiltName('o/app', 'go'), expired: false}]; };
    await download(9, ['go'], {get, url, name: id => prebuiltName('o/app', id), token: 'read'});
    assert.equal(fs.readFileSync('parts/release-go/app-windows-amd64.exe', 'utf8'), 'exe');
  } finally { globalThis.fetch = original; process.chdir(cwd); fs.rmSync(dir, {recursive: true, force: true}); }
});
