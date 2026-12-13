import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {batchFirstFill, batchPullRequests, changeCost, checkMoved, lastRecord, memberTestKeys, memberTools, memberTopics, parseBatch, parseComponents, plan, reached, recordName, roleRecord, takeWorldFolder, testedComponents, unchanged, worldArgs} from '../c/world.mjs';
import os from 'node:os';
import {toolsKey} from '../c/test.mjs';
import {releasePlan} from '../release/plan.mjs';
import {resolve} from '../topics.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const digest = n => `sha256:${String(n).repeat(64).slice(0, 64)}`;
const listText = `# The world's components.
ix/platform v0.1.4 ${digest(1)}
ix/tuner v0.1.32 ${digest(2)}

ix/looper v0.2.0 ${digest(3)}
`;
const batch = (change = {}) => ({version: 1, root: 'ix/ix', commit: sha(1), parent: sha(2), tag: 'v0.2.14',
  moved: [{repo: 'ix/tuner', from: {version: 'v0.1.31', digest: digest(4)}, to: {version: 'v0.1.32', digest: digest(2)}}], ...change});
const read = (change, options = {repository: 'ix/ix', sha: sha(1)}) => parseBatch(JSON.stringify(batch(change)), options);

test('release/components is a line a component: owner/repo, version and build-layer digest', () => {
  assert.deepEqual(parseComponents(listText), [
    {repo: 'ix/platform', version: 'v0.1.4', digest: digest(1)}, {repo: 'ix/tuner', version: 'v0.1.32', digest: digest(2)}, {repo: 'ix/looper', version: 'v0.2.0', digest: digest(3)}]);
  assert.throws(() => parseComponents('ix/tuner v0.1.32'), /line 1 isn't <owner\/repo> <version> sha256:<digest>/);
  assert.throws(() => parseComponents(`ix/tuner v0.1.32 ${digest(2)} extra`), /line 1/);
  assert.throws(() => parseComponents(`tuner v0.1.32 ${digest(2)}`), /line 1/);
  assert.throws(() => parseComponents(`ix/tuner v0.1.32 sha256:abc`), /line 1/);
  assert.throws(() => parseComponents(`ix/tuner v1 ${digest(2)}\nIX/Tuner v2 ${digest(3)}`), /lists IX\/Tuner twice/);
});

test("the list input names this root, this run's commit and the tag; every move is readable", () => {
  assert.equal(read().tag, 'v0.2.14');
  assert.equal(read({moved: [{repo: 'ix/new', from: null, to: {version: 'v0.1.0', digest: digest(5)}}]}).moved[0].from, null, 'a new component moves from null');
  assert.throws(() => parseBatch('{', {repository: 'ix/ix', sha: sha(1)}), /isn't JSON/);
  assert.throws(() => read({version: 2}), /version 2, not 1/);
  assert.throws(() => read({extra: 1}), /unknown field extra/);
  assert.throws(() => read({root: 'ix/other'}), /names the root ix\/other, not ix\/ix/);
  assert.throws(() => read({commit: sha(3)}), /not this run's/);
  assert.throws(() => read({parent: 'main'}), /no parent commit/);
  assert.throws(() => read({tag: 'v 1'}), /no tag/);
  assert.throws(() => read({moved: {}}), /no moved list/);
  assert.throws(() => read({moved: [{repo: 'ix/tuner', from: null, to: null}]}), /a move it can't read/);
  assert.throws(() => read({moved: [{repo: 'ix/tuner', from: null, to: {version: 'v1', digest: 'sha256:x'}}]}), /a move it can't read/);
});

test("every move in the input is what the commit's list holds", () => {
  const components = parseComponents(listText);
  checkMoved(read(), components);
  assert.throws(() => checkMoved(read({moved: [{repo: 'ix/tuner', from: null, to: {version: 'v0.1.33', digest: digest(2)}}]}), components), /doesn't list these moves.*ix\/tuner v0\.1\.33/);
  assert.throws(() => checkMoved(read({moved: [{repo: 'ix/absent', from: null, to: {version: 'v1', digest: digest(2)}}]}), components), /ix\/absent/);
});

test('the plan refuses a batch that is no number before it reads anything', async () => {
  await assert.rejects(plan({number: 'seven', text: JSON.stringify(batch()), repository: 'ix/ix', sha: sha(1), log: () => {}}), /not a batch number/);
  await assert.rejects(plan({number: '7', text: JSON.stringify(batch({tag: 'v0.2.15', moved: [{repo: 'ix/tuner', from: null, to: {version: 'v9', digest: digest(2)}}]})), repository: 'ix/ix', sha: sha(1), log: () => {}, readList: () => listText}), /doesn't list these moves/);
});

test("the role record: each component's key and uses from Ammon's lines, the program's inputs, sorted", () => {
  const record = roleRecord({root: 'ix/ix', commit: sha(1), tag: 'v0.2.14', programInputsKey: 'p1',
    components: [{name: 'tuner', key: 't', uses: ['platform', 'audio']}, {name: 'platform', key: 'p', uses: []}]});
  assert.deepEqual(record, {version: 1, root: 'ix/ix', commit: sha(1), tag: 'v0.2.14', inputs: 'p1', components: {platform: {key: 'p', uses: []}, tuner: {key: 't', uses: ['audio', 'platform']}}});
  assert.deepEqual(Object.keys(record.components), ['platform', 'tuner']);
  assert.throws(() => roleRecord({root: 'ix/ix', commit: sha(1), tag: 'v1', components: []}), /no program_inputs_key/);
});

test("no release when the program's link inputs are the last release's, and a release when there is none", async () => {
  assert.equal(unchanged({inputs: 'a'}, {inputs: 'a'}), true);
  assert.equal(unchanged({inputs: 'a'}, {inputs: 'b'}), false);
  assert.equal(unchanged({inputs: 'a'}, null), false);
  assert.equal(unchanged({inputs: 'a'}, {}), false);
  const seen = [];
  const get = async (address, options) => {
    seen.push([address, options]);
    if (address.endsWith('/releases/latest')) return {tag_name: 'v0.2.13', assets: [{name: 'ix.exe', browser_download_url: 'x'}, {name: recordName, browser_download_url: 'https://forgejo.example/ix/ix/releases/download/v0.2.13/record.json'}]};
    return JSON.stringify({inputs: 'a'});
  };
  assert.deepEqual(await lastRecord('ix/ix', {server: 'https://forgejo.example', get}), {inputs: 'a', release: 'v0.2.13'});
  assert.deepEqual(seen.map(([, options]) => options), [{allow404: true}, {text: true}]);
  assert.equal(await lastRecord('ix/ix', {server: 'https://forgejo.example', get: async () => null}), null, 'no release yet');
  assert.equal(await lastRecord('ix/ix', {server: 'https://forgejo.example', get: async () => ({tag_name: 'v0.1.0', assets: []})}), null, 'a release before records');
});

test('the cost against what changed: what moved reaches its users, and a test beyond them is named', () => {
  const components = [{name: 'platform', uses: []}, {name: 'audio', uses: ['platform']}, {name: 'tuner', uses: ['audio']}, {name: 'looper', uses: ['platform']}];
  assert.deepEqual([...reached([{repo: 'ix/audio'}], components)].sort(), ['audio', 'tuner']);
  assert.deepEqual([...reached([{repo: 'ix/platform'}], components)].sort(), ['audio', 'looper', 'platform', 'tuner']);
  const steps = [{step: 'test', how: 'ran', label: 'audio/test/mix_test [address]'}, {step: 'test', how: 'hit', label: 'platform/test/fs_test [address]'},
    {step: 'test', how: 'FAIL', label: 'looper/test/loop_test [address]'}, {step: 'compile', how: 'ran', label: 'tuner [unity]'}];
  assert.deepEqual(testedComponents(steps), ['audio', 'looper']);
  assert.deepEqual(changeCost(batch({moved: [{repo: 'ix/audio', from: null, to: {version: 'v1', digest: digest(1)}}]}), {steps, components}),
    {moved: ['ix/audio'], reached: ['audio', 'tuner'], tested: ['audio', 'looper'], beyond: ['looper']});
});

test("Ammon builds the root with every pulled component", () => {
  // No Ammon call carries -j: the machine's budget sets what runs at once (ORD-1162).
  assert.deepEqual(worldArgs({name: 'ix', folder: '/kept/c/world/ix.ix/test'}), ['.', '--name', 'ix', '--components', '/kept/c/world/ix.ix/test']);
  // A root carrying the world's outside list builds every library from it.
  assert.deepEqual(worldArgs({name: 'ix', folder: '/f', outside: '/root/release/outside.pin'}), ['.', '--name', 'ix', '--components', '/f', '--outside', '/root/release/outside.pin']);
  // An Ammon that takes --check-all runs every component's house checks in the world build.
  assert.deepEqual(worldArgs({name: 'ix', folder: '/f', outside: '/o.pin', checkAll: true}), ['.', '--name', 'ix', '--components', '/f', '--outside', '/o.pin', '--check-all']);
});

test('a C release (release-c) is one part, built on Windows', () => {
  const cfg = resolve({suites: ['c', 'release']}, ['release-c', 'app'], 'ix/ix');
  assert.deepEqual(cfg.release.toolchains, ['c']);
  assert.deepEqual(releasePlan(cfg).matrix.include, [{id: 'c', toolchain: 'c', target: '', features: '', noDefault: false, runner: 'windows-latest'}]);
});

test("c/world.yml: its inputs, a plan that attests, tests on both platforms, and the release kept as the root's release finds it", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'c', 'world.yml'), 'utf8'));
  // anvil sends batch and list; first_fill, a reason only ever logged (kb run-build), is optional.
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['batch', 'list', 'first_fill']);
  assert.equal(workflow.concurrency['cancel-in-progress'], false, 'anvil never cancels a batch, and nor does a newer one');
  assert.deepEqual(Object.keys(workflow.jobs), ['plan', 'test-linux', 'test-windows', 'release']);
  const runs = job => workflow.jobs[job].steps.filter(step => step.run).map(step => step.run);
  assert.ok(runs('plan').includes('node _ci/suites/c/world.mjs plan'));
  assert.equal(workflow.jobs['test-linux']['runs-on'], 'ubuntu-latest');
  assert.equal(workflow.jobs['test-windows']['runs-on'], 'windows-latest');
  for (const job of ['test-linux', 'test-windows']) assert.ok(runs(job).includes('node _ci/suites/c/world.mjs test'));
  // findWorldRelease counts the jobs named release, and reads the plan job's log.
  const release = workflow.jobs.release;
  assert.equal(release['runs-on'], 'windows-latest');
  assert.match(release.if, /needs\.plan\.outputs\.release == 'true'/);
  const upload = release.steps.find(step => String(step.uses).startsWith('forgejo/upload-artifact'));
  assert.equal(upload.with.name, '${{ steps.build.outputs.artifact }}');
  assert.equal(upload.with.path, 'dist/*');
  for (const job of Object.values(workflow.jobs)) for (const step of job.steps) {
    if (String(step.run || '').includes('_ci/suites/c/world.mjs') && step.run !== 'node _ci/suites/c/world.mjs plan') assert.equal(step.env.LIST, '${{ inputs.list }}');
  }
});

// A failed batch stops its other jobs (PIPT-124) with the run's own token: the suites' write
// integration admits only main, and refused anvil-proof/ix's batch on anvil/world (ORD-135), so a
// failed batch's other jobs ran on.
test("c/world.yml: each building job, on failure, cancels its own run with the run's own token", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'c', 'world.yml'), 'utf8'));
  for (const name of ['test-linux', 'test-windows', 'release']) {
    const steps = workflow.jobs[name].steps;
    const stop = steps.filter(step => step.run === 'node _ci/suites/stop-run.mjs');
    assert.equal(stop.length, 1, `${name} has one stop step`);
    assert.equal(stop[0].if, 'failure()', `${name} stops only on failure`);
    assert.equal(stop[0].env.TOKEN, '${{ github.token }}', `${name} stops with the run's own token`);
    assert.ok(steps.indexOf(stop[0]) === steps.length - 1, `${name} stops after everything that can fail`);
    assert.ok(!steps.some(step => String(step.uses).endsWith('forgejo-token') && step.with?.access === 'write'), `${name} takes no write integration token`);
  }
});

// A batch sets up every tool its members' test-tool- topics select, on the platform each is for
// (ORD-1066: entry's move tests need IX_TEST_CONPTY on Windows).
test("a batch's test tools are its members', each on its own platform", async () => {
  const asked = [];
  const topics = {'ix/entry': ['ci-c', 'test-tool-conpty'], 'ix/shell': ['ci-c', 'test-tool-bash', 'test-tool-hexdump'], 'ix/tuner': ['ci-c']};
  const get = async address => { asked.push(address); const repo = address.match(/repos\/(.+)\/topics$/)[1]; return {topics: topics[repo]}; };
  const members = await memberTopics(Object.keys(topics).map(repo => ({repo})), {server: 'https://f', get});
  assert.deepEqual(asked.sort(), ['https://f/api/v1/repos/ix/entry/topics', 'https://f/api/v1/repos/ix/shell/topics', 'https://f/api/v1/repos/ix/tuner/topics']);
  assert.deepEqual(members.map(member => member.repo), ['ix/entry', 'ix/shell', 'ix/tuner']);
  assert.deepEqual(memberTools(members, 'linux'), ['bash', 'hexdump']);
  assert.deepEqual(memberTools(members, 'win32'), ['conpty']);
  assert.deepEqual(memberTools([{repo: 'ix/tuner', topics: ['ci-c']}], 'linux'), []);
  // Each member's tools go in its own test runs' keys alone (ORD-1072).
  assert.deepEqual(memberTestKeys(members, 'linux'), ['--test-key', `ix/shell=${toolsKey(['bash', 'hexdump'])}`]);
  assert.deepEqual(memberTestKeys(members, 'win32'), ['--test-key', `ix/entry=${toolsKey(['conpty'])}`]);
  await assert.rejects(memberTopics([{repo: 'ix/gone'}], {server: 'https://f', get: async () => null}), /ix\/gone: Forgejo returned no topic list/);
});

test("a world folder is one job's while it builds: two jobs at once never share one, and a failed pull's is removed (ORD-1072)", () => {
  const slots = fs.mkdtempSync(path.join(os.tmpdir(), 'c-world-slots-')), log = () => {};
  try {
    const one = takeWorldFolder('ix/ix', 'release', {slots, pid: 1, now: 1000, log});
    const two = takeWorldFolder('ix/ix', 'release', {slots, pid: 2, now: 1000, log});
    assert.deepEqual([one.slot, two.slot], [1, 2]);
    assert.notEqual(one.folder, two.folder);
    fs.writeFileSync(path.join(one.folder, 'kept'), 'warm');
    one.give(true);
    one.give(false); // once only: a second call changes nothing
    // The next job takes the warm folder back.
    const three = takeWorldFolder('ix/ix', 'release', {slots, pid: 3, now: 2000, log});
    assert.equal(three.slot, 1);
    assert.equal(fs.readFileSync(path.join(three.folder, 'kept'), 'utf8'), 'warm');
    // A failed pull's folder is removed, not given back.
    two.give(false);
    three.give(true);
    assert.deepEqual(fs.readdirSync(slots).sort(), ['slot-1']);
    // A folder taken more than a day ago belongs to a job that died: removed.
    const dead = takeWorldFolder('ix/ix', 'release', {slots, pid: 4, now: 3000, log});
    const later = takeWorldFolder('ix/ix', 'release', {slots, pid: 5, now: 3000 + 25 * 3600 * 1000, log});
    assert.equal(fs.existsSync(dead.folder), false);
    assert.equal(later.slot, 2);
    later.give(true);
    assert.deepEqual(fs.readdirSync(slots).sort(), ['slot-2']);
  } finally { fs.rmSync(slots, {recursive: true, force: true}); }
});

test("a batch's First-fill reasons: the dispatch input and the root's pull requests its commit names", async () => {
  const message = 'World batch 7: 2 changes\n\n- Ammon v1.3.0 (anvil change 40, #812)\n- tuner: a filter (anvil change 41, #815)\n\nAnvil-World: ix/ix#7\n';
  assert.deepEqual(batchPullRequests(message), [812, 815]);
  const asked = [], logged = [];
  const get = async address => {
    asked.push(address);
    if (address.endsWith('/815')) throw new Error('HTTP 500');
    return {body: 'Moves ammon.pin.\nFirst-fill: Ammon moves, every key with it'};
  };
  const reasons = await batchFirstFill({repository: 'ix/ix', server: 'https://forgejo.test', input: 'First-fill: by hand', message, get, log: line => logged.push(line)});
  assert.deepEqual(reasons, ['by hand', '#812: Ammon moves, every key with it']);
  assert.deepEqual(asked, ['https://forgejo.test/api/v1/repos/ix/ix/pulls/812', 'https://forgejo.test/api/v1/repos/ix/ix/pulls/815']);
  assert.match(logged.join('\n'), /#815's First-fill lines weren't read: HTTP 500/);
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'c', 'world.yml'), 'utf8'));
  assert.equal(workflow.on.workflow_dispatch.inputs.first_fill.required, false);
});
