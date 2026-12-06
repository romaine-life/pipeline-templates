import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {decide, hasTrailer, newestStatus, unbatchable} from '../release/batch.mjs';

const sha = 'a'.repeat(40), url = 'https://forgejo.test/api/v1/repos/o/app';
const app = {matrix: {include: [{id: 'go'}]}, local: true, external: [], app: true, image: ''};
const cfg = {release: {toolchains: ['go'], app: true}};
const kinds = {plan: app, exists: () => false, npm: () => null};
const status = (over = {}) => ({id: 5, context: 'merge-queue / delivery', status: 'pending', creator: {login: 'merge-queue'}, ...over});
// The commit's statuses, page by page as Forgejo lists them (50 a page).
const statuses = pages => async address => {
  const page = Number(new URL(address).searchParams.get('page'));
  assert.ok(address.startsWith(`${url}/statuses/${sha}?limit=50&page=`));
  return pages[page - 1] || [];
};
const run = (over = {}) => decide({sha, cfg, trailed: () => true, url, log: () => {}, ...kinds, get: statuses([[status()]]), ...over});

test("a bump anvil pushed, whose delivery anvil holds, ends as a complete draft for its landing's batch", async () => {
  assert.equal(await run(), true);
  // The newest of the context's statuses decides, on any page.
  const filler = Array.from({length: 50}, (_, i) => ({id: 100 + i, context: 'Suite go / check-test-linux', status: 'success'}));
  assert.equal(await run({get: statuses([filler, [status({id: 7, status: 'success'}), status({id: 9})]])}), true);
  assert.equal(await run({get: statuses([[status({id: 9, status: 'success'}), status({id: 7})]])}), false);
});

test("anvil's renamed status and user hold the delivery as merge-queue's did (MQ-41)", async () => {
  const renamed = (over = {}) => status({context: 'anvil / delivery', creator: {login: 'anvil'}, ...over});
  assert.equal(await run({get: statuses([[renamed()]])}), true);
  assert.equal(await run({get: statuses([[status({creator: {login: 'anvil'}})]])}), true);
  // The newest of either name decides.
  assert.equal(await run({get: statuses([[status({id: 7}), renamed({id: 9, status: 'success'})]])}), false);
  assert.equal(await run({get: statuses([[renamed({id: 7, status: 'success'}), status({id: 9})]])}), true);
});

test('any other run publishes and delivers as it always has, saying why', async () => {
  const refused = async (over, why) => { const logs = []; assert.equal(await run({...over, log: line => logs.push(line)}), false, why); assert.match(logs.join('\n'), why); };
  await refused({trailed: () => false, get: () => { throw new Error('read the statuses'); }}, /names no prebuild/);
  await refused({get: statuses([[]])}, /No merge-queue \/ delivery status/);
  await refused({get: statuses([[status({creator: {login: 'nelson'}})]])}, /isn't merge-queue's/);
  await refused({get: statuses([[status({creator: null})]])}, /isn't merge-queue's/);
  await refused({get: statuses([[status({status: 'success'})]])}, /is success, not pending/);
  await refused({plan: {...app, app: false}}, /isn't an app's release/);
  await refused({plan: {...app, image: 'cluster'}}, /joins a cluster image/);
  await refused({plan: {...app, external: [{id: 'msix', workflow: 'build.yml'}]}}, /has external parts \(msix\), whose callback run completes and delivers it/);
  await refused({exists: file => file === '.forgejo/workflows/released.yml'}, /released\.yml runs once it is published/);
  await refused({cfg: {release: {...cfg.release, tofuProvider: true}}}, /OpenTofu provider/);
  await refused({npm: () => ({name: '@o/app'})}, /npm package/);
});

test('the kind of release is read from the checkout when not given', () => {
  assert.equal(unbatchable(cfg, kinds), null);
  assert.match(unbatchable({release: {module: true}}, {exists: () => false, npm: () => null}), /isn't an app's release/);
});

test('the trailer is read from the commit itself', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-trailer-')), from = process.cwd();
  try {
    const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=anvil', '-c', 'user.email=anvil@example.invalid', ...args], {cwd: dir, encoding: 'utf8'}); assert.equal(r.status, 0, r.stderr); };
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'Take o/lib v0.4.1');
    process.chdir(dir);
    assert.equal(hasTrailer(), false);
    git('commit', '-q', '--allow-empty', '-m', `Take o/lib v0.4.1\n\nAnvil-Prebuilt: o/lib@${sha}`);
    assert.equal(hasTrailer(), true);
  } finally { process.chdir(from); fs.rmSync(dir, {recursive: true, force: true}); }
});

test('the newest status of a context is found across pages', async () => {
  assert.equal(await newestStatus(sha, 'merge-queue / delivery', {get: statuses([[]]), url}), null);
});

test("the release suite asks only a pushed commit naming the trailer, and only then skips publish and deliver", async () => {
  const {default: YAML} = await import('yaml');
  const {suites} = await import('../lib.mjs');
  const jobs = YAML.parse(fs.readFileSync(path.join(suites, 'release', 'ci.yml'), 'utf8')).jobs;
  const step = jobs.finalize.steps.find(entry => entry.id === 'batch');
  assert.equal(step.run, 'node _ci/suites/release/batch.mjs');
  assert.equal(step.if, "steps.complete.outputs.ready == 'true' && !inputs.release-tag && contains(github.event.head_commit.message, 'Anvil-Prebuilt:')");
  assert.ok(jobs.finalize.steps.indexOf(step) > jobs.finalize.steps.findIndex(entry => entry.id === 'complete'));
  assert.equal(jobs.finalize.outputs.batch, '${{ steps.batch.outputs.batch }}');
  // Without the step's output (every run today) both read as before: batch is '' there.
  assert.equal(jobs.publish.if, "needs.finalize.outputs.ready == 'true' && needs.finalize.outputs.batch != 'true'");
  assert.equal(jobs.deliver.if, "needs.finalize.outputs.ready == 'true' && needs.finalize.outputs.app == 'true' && needs.finalize.outputs.batch != 'true'");
  for (const name of ['deliver', 'deploy-image']) assert.ok(jobs[name].needs.includes('publish'), `${name} follows publish`);
});
