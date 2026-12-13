import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {config} from '../config.mjs';
import {suites} from '../lib.mjs';
import {suiteScope} from '../inputs.mjs';
import {ammonBuildArgs, ammonRepository, beyondChecks, builtAmmon, gateArgs, gateLine, gatesWorld, readOnly, worldCheckout, worldRootName} from '../c/gate.mjs';

test("the world gate runs on Ammon's own pull requests alone (ORD-1154)", () => {
  assert.equal(ammonRepository, 'romaine-life/ammon');
  assert.equal(gatesWorld('romaine-life/ammon'), true);
  assert.equal(gatesWorld('Romaine-Life/Ammon'), true);
  assert.equal(gatesWorld('romaine-life/c-checker'), false);
  assert.equal(gatesWorld('ix/base'), false);
  assert.equal(gatesWorld('ix/ix'), false);
});

test("the c scope gates Ammon's pull request on each platform its tests run on, and nothing else's", async () => {
  const scope = async (repository, topics, event = 'pull_request') => (await suiteScope('c', {cfg: config(repository, topics, {files: [], read: () => null}),
    files: ['src/rules.c'], base: 'HEAD', repository, event, passed: () => false})).outputs;
  const gate = outputs => [outputs['world-gate-linux'], outputs['world-gate-windows']];
  // While Linux is paused (kb c-world-linux-paused, PIPT-153), the gate is Windows alone, whatever
  // the topics: Ammon's c-test-linux runs its own tests on Linux, not the world.
  assert.deepEqual(gate(await scope('romaine-life/ammon', ['ci-c', 'ci-release', 'c-test-linux', 'c-test-windows'])), ['false', 'true']);
  assert.deepEqual(gate(await scope('romaine-life/ammon', ['ci-c', 'ci-release'])), ['false', 'true']);
  assert.deepEqual(gate(await scope('romaine-life/ammon', ['ci-c', 'c-test-linux'])), ['false', 'false']);
  // A push to main isn't a pull request: the gate is a pull request's.
  assert.deepEqual(gate(await scope('romaine-life/ammon', ['ci-c'], 'push')), ['false', 'false']);
  assert.deepEqual(gate(await scope('ix/base', ['ci-c'])), ['false', 'false']);
  assert.deepEqual(gate(await scope('romaine-life/c-checker', ['ci-c'])), ['false', 'false']);
});

test("the pull request's Ammon is its program alone, built as its own check names it, from out/debug/bin", () => {
  // No Ammon call carries -j: the machine's budget sets what runs at once (ORD-1162).
  assert.deepEqual(ammonBuildArgs('romaine-life/ammon'), ['.', '--name', 'romaine-life/ammon', '--no-tests']);
  assert.equal(builtAmmon('/w', 'romaine-life/ammon', 'linux'), path.join('/w', 'out', 'debug', 'bin', 'romaine-life.ammon'));
  assert.equal(builtAmmon('/w', 'romaine-life/ammon', 'win32'), path.join('/w', 'out', 'debug', 'bin', 'romaine-life.ammon.exe'));
});

test('the world is built as Ammon says a rules change is tried: the root ix, every component checked', () => {
  assert.equal(worldRootName, 'ix/ix');
  assert.deepEqual(gateArgs({outside: '/w/release/outside.pin', server: 'https://f'}),
    ['.', '--name', 'ix', '--components', 'release/components', '--registry', 'https://f', '--outside', '/w/release/outside.pin', '--check-all']);
  // No --test-all: the gate is the checks; the world's batch runs every component's tests.
  assert.ok(!gateArgs({outside: null}).includes('--test-all'));
});

test('the gate reads the house store and never writes it: no run gets --store-token', async () => {
  const writer = await readOnly({name: 'ammon-v0.1.13-linux-x86_64'});
  assert.deepEqual(writer.args, []);
  writer.stop();
});

test('the gate says what ran beyond the house checks, which a rules-only change should not run', () => {
  const steps = [
    {step: 'check', how: 'ran'}, {step: 'check', how: 'ran'}, {step: 'check', how: 'hit'},
    {step: 'checks', how: 'ran'},
    {step: 'compile', how: 'hit'}, {step: 'link', how: 'hit'},
  ];
  // A component's check (`checks`) is a house check too, not a step beyond them.
  assert.deepEqual(beyondChecks(steps), {});
  assert.equal(gateLine(steps), 'the world gate: 3 check steps ran, 3 steps hit; nothing ran beyond the checks');
  const rebuilt = [...steps, {step: 'compile', how: 'ran'}, {step: 'compile', how: 'FAIL'}, {step: 'link', how: 'ran'}];
  assert.deepEqual(beyondChecks(rebuilt), {compile: 2, link: 1});
  assert.match(gateLine(rebuilt), /ran beyond the checks: compile 2, link 1 \(a rules-only Ammon change should rerun checks alone; ORD-1143\)$/);
});

test("the c suite's gate jobs: Ammon's pull request, ix/ix checked out with the read token, gate.mjs run", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'c', 'ci.yml'), 'utf8'));
  for (const [job, os, output] of [['world-gate-linux', 'ubuntu-latest', 'world-gate-linux'], ['world-gate-windows', 'windows-latest', 'world-gate-windows']]) {
    const j = workflow.jobs[job];
    assert.ok(j, job);
    assert.equal(j['runs-on'], os);
    assert.equal(j.needs, 'scope');
    assert.match(j.if, new RegExp(`needs\.scope\.outputs\.${output} == 'true'`));
    assert.equal(workflow.jobs.scope.outputs[output], `\${{ steps.scope.outputs.${output} }}`);
    const world = j.steps.find(step => step.with?.repository === worldRootName);
    assert.equal(world.with.path, worldCheckout);
    assert.equal(world.with.ref, 'main');
    // Each token is made just before the step that uses it (workflows.test.mjs).
    assert.equal(world.with.token, '${{ steps.forgejo-read-world.outputs.token }}');
    assert.equal(j.steps[j.steps.indexOf(world) - 1].id, 'forgejo-read-world');
    const run = j.steps.find(step => step.run?.includes('c/gate.mjs'));
    assert.equal(run.env.PRIVATE_GIT_TOKEN, '${{ steps.forgejo-read.outputs.token }}');
  }
});

test("a recorded pass of the tests doesn't skip the gate: it never said the world passes the change's rules", async () => {
  const cfg = config('romaine-life/ammon', ['ci-c', 'c-test-linux', 'c-test-windows'], {files: [], read: () => null});
  const {outputs} = await suiteScope('c', {cfg, files: ['src/rules.c'], base: 'HEAD', repository: 'romaine-life/ammon', event: 'pull_request', passed: () => true});
  assert.deepEqual([outputs['test-linux'], outputs['test-windows']], ['false', 'false']);
  assert.deepEqual([outputs['world-gate-linux'], outputs['world-gate-windows']], ['false', 'true']);
});
