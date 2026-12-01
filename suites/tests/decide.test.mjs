import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {decide, parseArguments} from '../decide.mjs';
import {suiteCommit, suites} from '../lib.mjs';
import {config} from '../config.mjs';
import {plan} from '../reuse.mjs';

// A repository with a base commit and a change on top of it, as a PR's base and head.
function fixture(files, change) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decide-'));
  const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {cwd: dir, encoding: 'utf8'}); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const write = entries => { for (const [file, text] of Object.entries(entries)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); } };
  write(files);
  git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  write(change); git('add', '.'); git('commit', '-qm', 'change');
  return {dir, base, head: git('rev-parse', 'HEAD'), remove: () => fs.rmSync(dir, {recursive: true, force: true})};
}
const goFiles = {'go.mod': 'module example.com/probe\n\ngo 1.24\n', 'main.go': 'package main\n\nfunc main() {}\n', 'README.md': '# Probe\n'};
const topics = ['ci-go', 'go-test-linux', 'go-test-windows'];
// What a check of the JSON reads: whether each check's inputs changed.
const changedChecks = decided => Object.fromEntries(Object.entries(decided.suites).map(([suite, {checks}]) => [suite, Object.fromEntries(Object.entries(checks).map(([key, check]) => [key, check.changed]))]));

test('decide names every suite the topics give, each check with its fingerprint, pass key and producer, and its outputs as strings', async () => {
  const repo = fixture(goFiles, {'main.go': 'package main\n\nfunc main() { println() }\n'});
  try {
    const decided = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics});
    assert.equal(decided.version, 1);
    assert.deepEqual(Object.keys(decided.suites), ['default', 'go']);
    for (const [suite, {workflow, outputs, checks}] of Object.entries(decided.suites)) {
      assert.equal(workflow, `${suite}/ci.yml`);
      for (const [name, value] of Object.entries(outputs)) assert.equal(typeof value, 'string', `${suite} ${name}`);
      assert.equal(outputs['suite-sha'], suiteCommit());
      // Pass reuse is the CI jobs' (reuse.mjs): decide names no fingerprints output and no reuse.
      assert.equal('fingerprints' in outputs || 'reuse' in outputs, false);
      for (const [key, check] of Object.entries(checks)) {
        assert.deepEqual(Object.keys(check).sort(), ['cacheKey', 'changed', 'check', 'fingerprint', 'key', 'producer', 'variant']);
        assert.equal(key, `${check.check}/${check.variant}`);
        assert.equal(check.key, key);
        assert.match(check.fingerprint, /^[0-9a-f]{64}$/);
        assert.equal(check.cacheKey, `ci-pass-v1-${check.check.replaceAll('.', '-')}-${check.variant}-${check.fingerprint}`);
        assert.deepEqual(Object.keys(check.producer).sort(), ['context', 'job', 'workflow']);
        assert.equal(check.producer.workflow, workflow);
        assert.equal(typeof check.changed, 'boolean');
      }
    }
    assert.deepEqual(changedChecks(decided), {
      // The rules read a Go repository's root sources; the fetch policy reads workflows and Dockerfiles.
      default: {'default.fetches/ubuntu-latest': false, 'default.logs/ubuntu-latest': true, 'default.rules/ubuntu-latest': true},
      go: {'go.format/ubuntu-latest': true, 'go.test/ubuntu-latest': true, 'go.test/windows-latest': true},
    });
    const go = decided.suites.go.outputs;
    assert.deepEqual([go.format, go.test, go['test-linux'], go['test-windows'], go['service-test']], ['true', 'true', 'true', 'true', 'false']);
    assert.deepEqual(decided.suites.go.checks['go.test/windows-latest'].producer, {workflow: 'go/ci.yml', job: 'check-test-windows', context: 'Suite go / check-test-windows (pull_request)'});
  } finally { repo.remove(); }
});

test("a check whose inputs the change didn't touch is unchanged and its output false; a topic change decides another suite set", async () => {
  const repo = fixture(goFiles, {'README.md': '# Probe\n\nMore.\n', 'notes.txt': 'notes\n'});
  try {
    const decided = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics});
    assert.deepEqual(changedChecks(decided).go, {'go.format/ubuntu-latest': false, 'go.test/ubuntu-latest': true, 'go.test/windows-latest': true});
    assert.equal(decided.suites.go.outputs.format, 'false');
    const readme = fixture(goFiles, {'README.md': '# Probe\n\nMore.\n'});
    try {
      const docs = await decide({dir: readme.dir, base: readme.base, head: readme.head, repository: 'test/decide', topics});
      assert.deepEqual(Object.values(changedChecks(docs).go), [false, false, false]);
      for (const name of ['format', 'test', 'test-linux', 'test-windows']) assert.equal(docs.suites.go.outputs[name], 'false', name);
      // Linux alone, and a service: Linux's tests are the service job's.
      const served = await decide({dir: readme.dir, base: readme.base, head: readme.head, repository: 'test/decide', topics: ['ci-go', 'ci-docs', 'service-postgres', 'unrelated']});
      assert.deepEqual(Object.keys(served.suites), ['default', 'docs', 'go']);
      assert.deepEqual(Object.keys(served.suites.go.checks), ['go.format/ubuntu-latest', 'go.test/services']);
      assert.equal(served.suites.docs.checks['docs.validate/ubuntu-latest'].changed, true);
      assert.equal(served.suites.go.outputs.postgres !== '', true);
      // A repository with no ci- topic runs the default suite alone.
      assert.deepEqual(Object.keys((await decide({dir: readme.dir, base: readme.base, head: readme.head, repository: 'test/decide', topics: []})).suites), ['default']);
    } finally { readme.remove(); }
  } finally { repo.remove(); }
});

test("decide's fingerprints are the ones the scope job plans for the same repository and suites", async () => {
  const repo = fixture(goFiles, {'main.go': 'package main\n\nfunc main() { println() }\n'});
  const from = process.cwd(), saved = process.env.CI_TOPICS;
  try {
    const decided = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics});
    process.chdir(repo.dir);
    process.env.CI_TOPICS = JSON.stringify(topics);
    for (const suite of ['default', 'go']) {
      // No pass is recorded, so reuse looks no further than its cache.
      const planned = await plan(suite, config('test/decide', topics), {repository: 'test/decide', url: 'http://pass.invalid', get: () => { throw new Error('no pass to read'); }, cache: {get: async () => null}});
      assert.deepEqual(Object.fromEntries(Object.entries(planned.checks).map(([key, entry]) => [key, entry.fingerprint])),
        Object.fromEntries(Object.entries(decided.suites[suite].checks).map(([key, entry]) => [key, entry.fingerprint])), suite);
    }
  } finally {
    process.chdir(from);
    if (saved === undefined) delete process.env.CI_TOPICS; else process.env.CI_TOPICS = saved;
    repo.remove();
  }
});

test('decide reads no network and no environment: no fetch, no token, no topics but its own', async () => {
  const repo = fixture(goFiles, {'main.go': 'package main\n\nfunc main() { println() }\n'});
  const fetch = globalThis.fetch, saved = {...process.env};
  try {
    globalThis.fetch = () => { throw new Error('decide fetched'); };
    for (const name of ['CI_TOPICS', 'CI_REPOSITORY', 'GITHUB_REPOSITORY', 'GITHUB_EVENT_NAME', 'GITHUB_ACTIONS', 'BASE', 'TOKEN', 'FORGEJO_TOKEN']) delete process.env[name];
    const decided = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics});
    assert.equal(decided.suites.go.checks['go.format/ubuntu-latest'].changed, true);
  } finally {
    globalThis.fetch = fetch;
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    repo.remove();
  }
});

test('decide refuses a checkout without head checked out, and arguments that name no change', async () => {
  const repo = fixture(goFiles, {'main.go': 'package main\n\nfunc main() { println() }\n'});
  try {
    await assert.rejects(decide({dir: repo.dir, base: repo.head, head: repo.base, repository: 'test/decide', topics}), /checked out, not/);
    await assert.rejects(decide({dir: repo.dir, base: 'main', head: repo.head, repository: 'test/decide', topics}), /base must be a full commit/);
    await assert.rejects(decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'decide', topics}), /owner\/name/);
    await assert.rejects(decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics: 'ci-go'}), /list of Forgejo topics/);
    // One refused call leaves the next to run.
    assert.equal((await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics})).version, 1);
    assert.throws(() => parseArguments(['--dir', repo.dir, '--base', repo.base]), /--head is required/);
    assert.throws(() => parseArguments(['--dir', repo.dir, '--dir', repo.dir]), /usage/);
    assert.deepEqual(parseArguments(['--dir', '.', '--base', 'b', '--head', 'h', '--repo', 'o/n', '--topics', 'ci-go, go-test-windows,']).topics, ['ci-go', 'go-test-windows']);
    assert.deepEqual(parseArguments(['--dir', '.', '--base', 'b', '--head', 'h', '--repo', 'o/n', '--topics', '']).topics, []);
  } finally { repo.remove(); }
});

test('the command prints the decision as JSON on stdout alone', async () => {
  const repo = fixture(goFiles, {'main.go': 'package main\n\nfunc main() { println() }\n'});
  try {
    const result = spawnSync(process.execPath, [path.join(suites, 'decide.mjs'), '--dir', repo.dir, '--base', repo.base, '--head', repo.head, '--repo', 'test/decide', '--topics', topics.join(',')], {encoding: 'utf8', cwd: os.tmpdir()});
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics}));
    const refused = spawnSync(process.execPath, [path.join(suites, 'decide.mjs'), '--dir', repo.dir], {encoding: 'utf8'});
    assert.notEqual(refused.status, 0);
    assert.equal(refused.stdout, '');
  } finally { repo.remove(); }
});
