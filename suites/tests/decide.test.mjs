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
    assert.equal(decided.version, 2);
    assert.equal(decided.suitesSHA, suiteCommit());
    assert.equal(decided.pr, null);
    assert.deepEqual(decided.attest, {release: null, 'cluster-image': null, 'web-image': null});
    assert.deepEqual(Object.keys(decided.suites), ['default', 'go']);
    for (const [suite, {workflow, outputs, checks}] of Object.entries(decided.suites)) {
      assert.equal(workflow, `${suite}/ci.yml`);
      for (const [name, value] of Object.entries(outputs)) assert.equal(typeof value, 'string', `${suite} ${name}`);
      assert.equal(outputs['suite-sha'], suiteCommit());
      // The reuse lookup's outputs are the native scope job's alone (reuse.mjs): decide takes passes.
      assert.equal('fingerprints' in outputs || 'reuse' in outputs, false);
      for (const [key, check] of Object.entries(checks)) {
        assert.deepEqual(Object.keys(check).sort(), ['cacheKey', 'changed', 'check', 'fingerprint', 'key', 'producer', 'reused', 'variant']);
        assert.equal(check.reused, false);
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
    // The check jobs the suite's run starts: each whose condition the outputs meet.
    assert.deepEqual(decided.suites.go.jobs, {'check-format': true, 'check-test-linux': true, 'check-test-windows': true, 'check-services': false});
    assert.deepEqual(decided.suites.default.jobs, {'check-fetches': false, 'check-rules': true, 'check-logs': true});
    assert.deepEqual(decided.suites.go.checks['go.test/windows-latest'].producer, {workflow: 'go/ci.yml', job: 'check-test-windows', context: 'Suite go / check-test-windows (pull_request)'});
  } finally { repo.remove(); }
});

test("a check whose inputs the change didn't touch is unchanged and its output false; a topic change decides another suite set", async () => {
  const repo = fixture(goFiles, {'README.md': '# Probe\n\nMore.\n', 'notes.txt': 'notes\n'});
  try {
    // notes.txt is no Go input, nor named by any source: no check reads it (PIPT-109).
    const decided = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics});
    assert.deepEqual(changedChecks(decided).go, {'go.format/ubuntu-latest': false, 'go.test/ubuntu-latest': false, 'go.test/windows-latest': false});
    assert.equal(decided.suites.go.outputs.format, 'false');
    // A file a test names, as it reads a fixture, is an input of the tests.
    const named = fixture({...goFiles, 'main_test.go': 'package main\n\nconst fixture = "notes.txt"\n', 'notes.txt': 'notes\n'}, {'notes.txt': 'changed\n'});
    try { assert.deepEqual(changedChecks(await decide({dir: named.dir, base: named.base, head: named.head, repository: 'test/decide', topics})).go, {'go.format/ubuntu-latest': false, 'go.test/ubuntu-latest': true, 'go.test/windows-latest': true}); }
    finally { named.remove(); }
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
    assert.equal((await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics})).version, 2);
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

// A recorded pass of a check's exact inputs (anvil's ledger, MQ-12) is reused: the check reads as
// passed, so its output is false and its job isn't started, and the pass it reuses is named.
test('a changed check whose fingerprint has a recorded pass is reused, and its job is not started', async () => {
  const repo = fixture(goFiles, {'main.go': 'package main\n\nfunc main() { println() }\n'});
  try {
    const first = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics});
    const format = first.suites.go.checks['go.format/ubuntu-latest'], fetches = first.suites.default.checks['default.fetches/ubuntu-latest'];
    const pass = {sha: 'a'.repeat(40), url: 'https://forgejo.test/o/r/actions/runs/4/jobs/0', covered: []};
    const passes = {[format.fingerprint]: pass, [fetches.fingerprint]: {...pass, sha: 'b'.repeat(40)}};
    const decided = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics, passes, pr: 12});
    assert.equal(decided.pr, 12);
    assert.deepEqual(decided.suites.go.checks['go.format/ubuntu-latest'], {...format, reused: true, pass});
    assert.equal(decided.suites.go.outputs.format, 'false');
    assert.equal(decided.suites.go.jobs['check-format'], false);
    // The tests' inputs have no pass: they still run.
    assert.equal(decided.suites.go.checks['go.test/ubuntu-latest'].reused, false);
    assert.equal(decided.suites.go.jobs['check-test-linux'], true);
    // A pass never makes a check run, nor counts for one the change didn't touch.
    assert.equal(decided.suites.default.checks['default.fetches/ubuntu-latest'].reused, false);
    assert.equal('pass' in decided.suites.default.checks['default.fetches/ubuntu-latest'], false);
    await assert.rejects(decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics, passes: {[format.fingerprint]: {url: 'x'}}}), /passes must map/);
    await assert.rejects(decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics, pr: 'twelve'}), /pull request number/);
  } finally { repo.remove(); }
});

// What a suite's scope job logs as its attestation today (prior-build.mjs attest, prior-image.mjs
// attest), run in the checkout as the job runs it.
function scopeAttests(dir, script, args, topics, version, extra = {}) {
  const env = {...process.env, CI_TOPICS: JSON.stringify(topics), CI_REPOSITORY: 'test/decide', GITHUB_REPOSITORY: 'test/decide', VERSION: version, ...extra};
  const result = spawnSync(process.execPath, [path.join(suites, script), 'attest', ...args], {cwd: dir, env, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split('\n').filter(line => / \{/.test(line)).map(line => JSON.parse(line.slice(line.indexOf(' ') + 1)).fingerprint);
}
const releaseFiles = {
  'Cargo.toml': '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n', 'src/main.rs': 'fn main() {}\n',
  'Dockerfile': 'FROM scratch\nCOPY src/ /src/\n', 'README.md': '# Probe\n',
};
const tags = [{name: 'v0.3.4', sha: 'a'.repeat(40)}, {name: 'v0.3.10', sha: 'b'.repeat(40)}, {name: 'v0.2.99', sha: 'c'.repeat(40)}];

// With the repository's tags, decide numbers the version a PR's builds stamp as the release
// would (actions/release-version), and attests those builds as their scope job does today, so a
// merge finds the PR's build by the same fingerprint (release/prior-build.mjs).
test("the tags give a PR's build its version, and attest is the fingerprint the scope job attests", async () => {
  const repo = fixture(releaseFiles, {'src/main.rs': 'fn main() { println!(); }\n'});
  try {
    const release = ['ci-release', 'release-rust'];
    const decided = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics: release, tags});
    const outputs = decided.suites.release.outputs;
    assert.equal(outputs['check-version'], 'v0.3.11');
    assert.deepEqual([outputs.build, outputs['has-local'], outputs['local-part']], ['true', 'true', 'true']);
    assert.deepEqual(JSON.parse(outputs.matrix).include.map(part => part.id), ['rust-x86_64-unknown-linux-gnu']);
    assert.deepEqual(decided.suites.release.jobs, {'check-build': true, 'check-package': true, 'check-manifest': false});
    assert.deepEqual(decided.attest, {release: {version: 'v0.3.11', fingerprint: scopeAttests(repo.dir, 'release/prior-build.mjs', [], release, 'v0.3.11')[0]}, 'cluster-image': null, 'web-image': null});

    const cluster = ['ci-cluster-service', 'cluster-image'];
    const image = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics: cluster, tags});
    assert.equal(image.suites['cluster-service'].outputs['check-version'], 'v0.3.11');
    assert.equal(image.suites['cluster-service'].jobs['check-image'], true);
    const [fingerprint] = scopeAttests(repo.dir, 'cluster-service/prior-image.mjs', ['cluster'], cluster, 'v0.3.11');
    assert.deepEqual(image.attest, {release: null, 'cluster-image': {version: 'v0.3.11', fingerprint, fingerprints: [fingerprint]}, 'web-image': null});

    // Without tags nothing is numbered, so nothing is attested; a change the builds don't read
    // stamps nothing.
    const untagged = await decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics: release});
    assert.equal(untagged.suites.release.outputs['check-version'], '');
    assert.deepEqual(untagged.attest, {release: null, 'cluster-image': null, 'web-image': null});
    const docs = fixture(releaseFiles, {'README.md': '# Probe\n\nMore.\n'});
    try {
      const unchanged = await decide({dir: docs.dir, base: docs.base, head: docs.head, repository: 'test/decide', topics: release, tags});
      assert.equal(unchanged.suites.release.outputs['check-version'], '');
      assert.equal(unchanged.attest.release, null);
      assert.deepEqual(unchanged.suites.release.jobs, {'check-build': false, 'check-package': false, 'check-manifest': false});
    } finally { docs.remove(); }
  } finally { repo.remove(); }
});

// A world member's pull request (--world, as the scope job reads world.mjs) builds and tests
// nothing of its own: no release build, no image and no Rust tests, as its own scope jobs decide
// (PIPT-107, PIPT-110); its cheap checks still run.
test("a world member's decision builds no release, image or test of its own", async () => {
  const repo = fixture(releaseFiles, {'src/main.rs': 'fn main() { println!(); }\n'});
  try {
    const member = ['ci-rust', 'rust-test-linux', 'ci-cluster-service', 'cluster-image'], release = ['ci-release', 'release-rust'];
    const decided = (topics, world) => decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'ordos/probe', topics, tags, ...(world ? {world} : {})});
    const outside = await decided(member), inside = await decided(member, 'ordos/ordos');
    assert.deepEqual([outside.suites['cluster-service'].jobs['check-image'], outside.suites.rust.jobs['check-test-linux']], [true, true]);
    assert.deepEqual([inside.suites['cluster-service'].jobs['check-image'], inside.suites.rust.jobs['check-test-linux']], [false, false]);
    assert.equal(inside.suites['cluster-service'].outputs.world, 'ordos/ordos');
    assert.equal(inside.suites.rust.jobs['check-format'], outside.suites.rust.jobs['check-format']);
    assert.equal((await decided(release)).suites.release.jobs['check-build'], true);
    assert.equal((await decided(release, 'ordos/ordos')).suites.release.jobs['check-build'], false);
    await assert.rejects(decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'ordos/probe', topics: member, world: 'not a repo'}), /world must be its root's owner\/name/);
    assert.equal(parseArguments(['--dir', '.', '--base', 'b', '--head', 'h', '--repo', 'o/n', '--topics', '', '--world', 'ordos/ordos']).world, 'ordos/ordos');
  } finally { repo.remove(); }
});

// A pull request's companions (companions.mjs) reach the release suite too (MQ-31): check-build
// builds with them, so their heads are in its package check's fingerprint and in the build the
// scope job attests. A merge builds with none, so it never publishes a pull request's build that
// held a companion's unlanded code; with none, nothing changes.
test("a release's check-build builds with the companions, whose heads are in its package check and attested build", async () => {
  const repo = fixture(releaseFiles, {'src/main.rs': 'fn main() { println!(); }\n'});
  try {
    const release = ['ci-release', 'release-rust'];
    const companions = [{repo: 'romaine-life/logline', number: 4, sha: '4'.repeat(40)}];
    const at = list => decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics: release, tags, companions: list});
    const none = await at([]), one = await at(companions), pushed = await at([{...companions[0], sha: '5'.repeat(40)}]);
    assert.equal(none.suites.release.outputs.companions, '[]');
    assert.deepEqual(JSON.parse(one.suites.release.outputs.companions), companions);
    assert.equal(one.suites.release.jobs['check-build'], true);
    const pkg = decided => Object.values(decided.suites.release.checks).find(check => check.check === 'release.package').fingerprint;
    assert.notEqual(pkg(one), pkg(none));
    assert.notEqual(pkg(pushed), pkg(one));
    assert.notEqual(one.attest.release.fingerprint, none.attest.release.fingerprint);
    assert.notEqual(pushed.attest.release.fingerprint, one.attest.release.fingerprint);
    // The same fingerprints the scope job attests, with and without its companions.
    assert.equal(one.attest.release.fingerprint, scopeAttests(repo.dir, 'release/prior-build.mjs', [], release, 'v0.3.11', {COMPANIONS: JSON.stringify(companions)})[0]);
    assert.equal(none.attest.release.fingerprint, scopeAttests(repo.dir, 'release/prior-build.mjs', [], release, 'v0.3.11', {COMPANIONS: ''})[0]);
  } finally { repo.remove(); }
});

test('the command reads passes and tags from files and the pull request by number', async () => {
  const repo = fixture(releaseFiles, {'src/main.rs': 'fn main() { println!(); }\n'});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decide-files-'));
  try {
    fs.writeFileSync(path.join(dir, 'tags.json'), JSON.stringify(tags));
    fs.writeFileSync(path.join(dir, 'passes.json'), '{}');
    const args = ['--dir', repo.dir, '--base', repo.base, '--head', repo.head, '--repo', 'test/decide', '--topics', 'ci-release,release-rust'];
    const change = parseArguments([...args, '--tags', path.join(dir, 'tags.json'), '--passes', path.join(dir, 'passes.json'), '--pr', '7']);
    assert.deepEqual([change.tags, change.passes, change.pr], [tags, {}, 7]);
    assert.throws(() => parseArguments([...args, '--pr', '7a']), /pull request number/);
    const result = spawnSync(process.execPath, [path.join(suites, 'decide.mjs'), ...args, '--tags', path.join(dir, 'tags.json'), '--passes', path.join(dir, 'passes.json'), '--pr', '7'], {encoding: 'utf8', cwd: os.tmpdir()});
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), await decide(change));
  } finally { repo.remove(); fs.rmSync(dir, {recursive: true, force: true}); }
});
