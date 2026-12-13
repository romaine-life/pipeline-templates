import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {parseGroup} from '../go/group.mjs';
import {findAll} from '../release/prior-build.mjs';
import {artifactName, batchCommits, buildEnvironment, cacheJob, findWorldRelease, holdCommit, marker, planRelease} from '../release/world-release.mjs';
import {cargoRoutes, lockSources} from '../release/group.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
// A world batch's group: ordos built with tuimail's and netclient's crates at their batch commits,
// and ordos's release at its batch commit and tag.
const world = (change = {}) => ({
  version: 3, repo: 'ordos/ordos', sha: sha(1),
  libraries: [
    {repo: 'ix/tuimail', sha: sha(2), module: 'forgejo.romaine.life/ix/tuimail#tuimail', dir: '', kind: 'cargo'},
    {repo: 'ix/netclient', sha: sha(3), module: 'forgejo.romaine.life/ix/netclient#netclient', dir: '', kind: 'cargo'},
  ],
  members: [{repo: 'ordos/ordos', sha: sha(1), topics: ['ci-rust', 'ci-release'], modules: [{path: 'forgejo.romaine.life/ix/ix#ordos', dir: '', kind: 'cargo', root: ''}]}],
  release: {repo: 'ordos/ordos', sha: sha(1), tag: 'v0.1.14'},
  ...change,
});

test("a version 3 group names the root's release at the group's own commit, with its tag", () => {
  assert.deepEqual(parseGroup(JSON.stringify(world())).release, {repo: 'ordos/ordos', sha: sha(1), tag: 'v0.1.14'});
  const {release, ...without} = world();
  assert.equal(parseGroup(JSON.stringify(without)).release, undefined, 'a group without a release is as before');
  const refused = (change, why) => assert.throws(() => parseGroup(JSON.stringify(world(change))), why);
  refused({release: {repo: 'ordos/tuimail', sha: sha(1), tag: 'v1.0.0'}}, /isn't the group's ordos\/ordos/);
  refused({release: {repo: 'ordos/ordos', sha: sha(2), tag: 'v1.0.0'}}, /isn't the group's ordos\/ordos/);
  refused({release: {repo: 'ordos/ordos', sha: sha(1), tag: 'main'}}, /isn't a release tag/);
  refused({release: {repo: 'ordos/ordos', sha: sha(1), tag: 'v1.0.0', extra: 1}}, /unknown field extra/);
  refused({release: {repo: 'ordos/ordos', sha: sha(1)}}, /needs tag/);
});

const parts = [{id: 'rust-x86_64-pc-windows-msvc', toolchain: 'rust', target: 'x86_64-pc-windows-msvc', installTarget: 'x86_64-pc-windows-msvc', runner: 'windows-latest'}];

test("the plan builds the root's release parts, one job each, and attests them in its log", () => {
  const lines = [], asked = [];
  const read = member => { asked.push(member); return {parts, fingerprint: 'f'.repeat(64), inputs: {files: 'abc'}}; };
  const planned = planRelease(parseGroup(JSON.stringify(world())), '20', {read, log: line => lines.push(line)});
  assert.deepEqual(JSON.parse(planned.matrix), {include: parts});
  assert.equal(planned.tag, 'v0.1.14');
  assert.deepEqual(asked, [{repo: 'ordos/ordos', commit: sha(1), tag: 'v0.1.14', topics: ['ci-rust', 'ci-release']}], 'read at the batch commit and tag, with the root\'s topics');
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(marker));
  assert.deepEqual(JSON.parse(lines[0].slice(marker.length)), {batch: 20, root: 'ordos/ordos', repo: 'ordos/ordos', commit: sha(1), tag: 'v0.1.14', fingerprint: 'f'.repeat(64), parts: ['rust-x86_64-pc-windows-msvc'], inputs: {files: 'abc'}});
});

test("the plan builds no release for a group without one, or a root whose release can't build here, and attests nothing", () => {
  const {release, ...rest} = world();
  for (const [group, read] of [
    [rest, () => assert.fail('nothing is read without a release')],
    [world(), () => ({skip: 'a module: its release builds nothing'})],
    [world(), () => { throw new Error('at-app.toml\nis broken'); }],
  ]) {
    const lines = [];
    assert.equal(planRelease(parseGroup(JSON.stringify(group)), '20', {read, log: line => lines.push(line)}).matrix, '');
    assert.ok(!lines.some(line => line.startsWith(marker)));
    assert.ok(lines.every(line => !line.includes('\n')), 'a reason stays on its line, where no attestation can start');
  }
});

test("the build holds only the batch commits the root's locks take", () => {
  const sources = lockSources([
    'source = "git+https://forgejo.romaine.life/ix/tuimail#' + sha(2) + '"',
    'source = "git+https://forgejo.romaine.life/ix/netclient#' + sha(9) + '"',
    'source = "git+https://forgejo.romaine.life/ix/kb#' + sha(4) + '"',
  ].join('\n'));
  assert.deepEqual(batchCommits(parseGroup(JSON.stringify(world())), sources), [{repo: 'ix/tuimail', sha: sha(2)}], 'netclient\'s lock entry is another commit, kb no batch member');
});

test("the build uses the release build job's build folder, and routes cargo's fetches through the git command line", () => {
  const env = buildEnvironment({GITHUB_JOB: 'release', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a', GIT_CONFIG_VALUE_0: 'b'}, [['url.file:///x.insteadOf', 'https://f/ordos/tuimail']], ['ci-rust', 'ci-release']);
  assert.equal(env.GITHUB_JOB, cacheJob);
  // build.mjs reads the root's topics (config): the group's, which the plan fingerprinted (world batch 27 failed without them).
  assert.equal(env.CI_TOPICS, '["ci-rust","ci-release"]');
  assert.throws(() => buildEnvironment({}, [], undefined), /root's topics/);
  assert.equal(env.CARGO_NET_GIT_FETCH_WITH_CLI, 'true');
  assert.deepEqual([env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1], ['2', 'a', 'url.file:///x.insteadOf', 'https://f/ordos/tuimail']);
  assert.equal(buildEnvironment({GITHUB_JOB: 'release'}, [], []).CARGO_NET_GIT_FETCH_WITH_CLI, undefined);
  assert.equal(artifactName('ordos/ordos', 'rust-x86_64-pc-windows-msvc'), 'prebuilt-ordos.ordos-rust-x86_64-pc-windows-msvc');
});

const git = (args, cwd, env = process.env) => {
  const result = spawnSync('git', args, {cwd, env, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

// What cargo does with a git dependency named by its repository alone and a locked commit, with
// the git command line: fetch the repository's branches and HEAD into its database, then look for
// the commit there (cargo's sources/git/utils.rs fetch, a Rev that isn't GitHub's).
test("a batch commit on no branch reaches cargo's fetch through its held repository, and the mirror is reused", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'world-release-'));
  try {
    const served = path.join(root, 'served', 'ordos', 'tuimail.git'), work = path.join(root, 'work');
    git(['init', '-q', '-b', 'main', work]);
    const commit = message => { fs.writeFileSync(path.join(work, 'f'), message); git(['add', '.'], work); git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', message], work); return git(['rev-parse', 'HEAD'], work); };
    commit('main');
    git(['clone', '-q', '--bare', work, served]);
    // The batch commit, staged as anvil stages it: on refs/anvil/world/<n>, no branch.
    const batch = commit('batch');
    git(['push', '-q', served, `${batch}:refs/anvil/world/20`], work);
    const url = repo => pathToFileURL(path.join(root, 'served', ...repo.split('/'))).href + '.git';
    const mirror = path.join(root, 'cache', 'ordos.tuimail.git'), held = path.join(root, 'temp', 'ordos.tuimail.git'), lines = [];
    await holdCommit({repo: 'ordos/tuimail', sha: batch}, held, {url: url('ordos/tuimail'), env: process.env, mirror, log: line => lines.push(line)});
    assert.match(lines[0], /ordos\/tuimail: holds its batch commit/);

    const lockURL = 'https://forgejo.example/ordos/tuimail';
    const routes = cargoRoutes([{url: lockURL, commit: batch}], new Map([['ordos/tuimail', held]]));
    const env = {...process.env, GIT_CONFIG_COUNT: String(routes.length), ...Object.fromEntries(routes.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]]))};
    const db = path.join(root, 'db');
    git(['init', '-q', '--bare', db]);
    git(['fetch', '--force', '--update-head-ok', lockURL, '+refs/heads/*:refs/remotes/origin/*', '+HEAD:refs/remotes/origin/HEAD'], db, env);
    assert.equal(git(['cat-file', '-t', batch], db), 'commit');

    // The next batch's hold reuses the mirror: the job's repository is made new, the mirror kept.
    const next = commit('next');
    git(['push', '-q', served, `${next}:refs/anvil/world/21`], work);
    await holdCommit({repo: 'ordos/tuimail', sha: next}, held, {url: url('ordos/tuimail'), env: process.env, mirror, log: () => {}});
    assert.equal(git(['rev-parse', 'HEAD'], held), next);
    assert.deepEqual(git(['for-each-ref', '--format=%(refname)', 'refs/world/'], mirror).split('\n').sort(), [`refs/world/${batch}`, `refs/world/${next}`].sort());
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

// The root's runs as Forgejo lists them, the plan job's log lines and the run's release jobs.
const dispatched = (id, extra = {}) => ({id, workflow_id: 'default/group.yml', event: '', trigger_event: 'workflow_dispatch', trigger_user: {login: 'merge-queue'}, commit_sha: sha(1), ...extra});
const proof = (change = {}) => ({batch: 20, root: 'ordos/ordos', repo: 'ordos/ordos', commit: sha(1), tag: 'v0.1.14', fingerprint: 'f'.repeat(64), parts: ['rust-x86_64-pc-windows-msvc'], ...change});
const kept = id => [{id, name: 'prebuilt-ordos.ordos-rust-x86_64-pc-windows-msvc', expired: false, expires_at: new Date(Date.now() + 3 * 86400e3).toISOString()}];
const passed = run => [{id: run * 10, name: 'plan', status: 'success'}, {id: run * 10 + 1, name: 'release (rust, x86_64-pc-windows-msvc)', status: 'success'}, {id: run * 10 + 2, name: 'rust-windows', status: 'success'}];
function fakeRoot({runs, proofs = {}, artifacts = {}, jobs = {}}) {
  const seen = [];
  const get = async address => {
    seen.push(address);
    const url = new URL(address);
    let match;
    if (url.pathname.endsWith('/actions/runs')) return {workflow_runs: Number(url.searchParams.get('page')) === 1 ? runs : []};
    if ((match = /\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname))) return jobs[match[1]] ?? passed(Number(match[1]));
    if ((match = /\/actions\/jobs\/(\d+)\/logs$/.exec(url.pathname))) return (proofs[Number(match[1]) / 10] || []).map(entry => JSON.stringify({content: marker + JSON.stringify(entry)})).join('\n');
    if ((match = /\/actions\/runs\/(\d+)\/artifacts$/.exec(url.pathname))) return artifacts[match[1]] ?? [];
    throw new Error(`unexpected ${address}`);
  };
  return {get, seen};
}
const find = (fake, extra = {}) => findWorldRelease({source: {root: 'ordos/ordos', batch: 20}, fingerprint: 'f'.repeat(64), parts: ['rust-x86_64-pc-windows-msvc'],
  repository: 'ordos/ordos', sha: sha(1), version: 'v0.1.14', token: 'read', server: 'https://forgejo.example', get: fake.get, probe: async () => true, log: () => {}, ...extra});

test("the root's release publishes the files its batch's run built of this exact commit, tag and fingerprint", async () => {
  const fake = fakeRoot({
    runs: [dispatched(7), dispatched(8, {trigger_user: {login: 'nelson'}}), dispatched(9, {trigger_event: 'push', event: 'push'}), dispatched(6, {workflow_id: 'release/ci.yml'}), dispatched(4, {commit_sha: sha(5)}), dispatched(5)],
    // Run 7 is another batch's; 8's and 9's aren't anvil's dispatches; 4 is at another commit; 5 is the batch's.
    proofs: {7: [proof({batch: 21})], 8: [proof()], 9: [proof()], 4: [proof()], 5: [proof()]},
    artifacts: {5: kept(55)},
  });
  const found = await find(fake);
  assert.deepEqual([found.run, found.repo, found.artifacts.map(artifact => artifact.id)], [5, 'ordos/ordos', [55]]);
  assert.ok(!['/runs/8/', '/runs/9/', '/runs/6/', '/runs/4/'].some(run => fake.seen.some(address => address.includes(run))), 'only anvil\'s dispatches of the group workflow at this commit are read');
  // Forgejo is asked for this commit's runs alone, not the root's newest.
  assert.ok(fake.seen.filter(address => address.includes('/actions/runs?')).every(address => new URL(address).searchParams.get('head_sha') === sha(1)));
});

test("the root's release builds when its batch's run didn't build exactly this, or built it and failed", async () => {
  const runs = [dispatched(5)], lines = [];
  const none = async (fake, why, extra = {}) => assert.equal(await find(fake, extra), null, why);
  await none(fakeRoot({runs, proofs: {5: [proof({tag: 'v0.1.15'})]}, artifacts: {5: kept(55)}}), 'another tag');
  await none(fakeRoot({runs, proofs: {5: [proof({fingerprint: 'e'.repeat(64)})]}, artifacts: {5: kept(55)}}), 'other inputs');
  await none(fakeRoot({runs, proofs: {5: [proof({parts: ['rust-x86_64-unknown-linux-gnu']})]}, artifacts: {5: kept(55)}}), 'other parts');
  await none(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: []}}), 'nothing kept');
  await none(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}, jobs: {5: passed(5).map(job => job.name.startsWith('release') ? {...job, status: 'failure'} : job)}}), 'a failed release job');
  await none(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}, jobs: {5: passed(5).filter(job => !job.name.startsWith('release'))}}), 'no release job');
  await none(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}, jobs: {5: passed(5).map(job => job.name === 'plan' ? {...job, status: 'failure'} : job)}}), 'a failed plan');
  await none(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}}), 'no read token', {token: ''});
  await none(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}}), 'a member\'s release', {repository: 'ordos/tuimail'});
  await find(fakeRoot({runs, proofs: {5: [proof({fingerprint: 'e'.repeat(64)})]}, artifacts: {5: kept(55)}}), {log: line => lines.push(line)});
  assert.match(lines.join('\n'), /run 5: it built fingerprint e{64}, not this release's f{64}/);
  assert.equal(await findWorldRelease({source: null}), null);
  await assert.rejects(find(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}}), {probe: async () => false}), /can't be downloaded with a read token/);
});

test("a C world's root publishes what its batch's c/world.yml run built, as a Rust world's publishes its group's (ORD-136)", async () => {
  const cPart = ['c'], cKept = id => [{id, name: 'prebuilt-ordos.ordos-c', expired: false, expires_at: new Date(Date.now() + 3 * 86400e3).toISOString()}];
  const cJobs = run => [{id: run * 10, name: 'plan', status: 'success'}, {id: run * 10 + 1, name: 'release', status: 'success'}, {id: run * 10 + 2, name: 'test-windows', status: 'success'}];
  const fake = fakeRoot({runs: [dispatched(5, {workflow_id: 'c/world.yml'}), dispatched(6, {workflow_id: 'c/other.yml'})], proofs: {5: [proof({parts: cPart})], 6: [proof({parts: cPart})]}, artifacts: {5: cKept(55), 6: cKept(66)}, jobs: {5: cJobs(5), 6: cJobs(6)}});
  const found = await find(fake, {parts: cPart});
  assert.deepEqual([found.run, found.artifacts.map(artifact => artifact.id)], [5, [55]]);
  assert.ok(!fake.seen.some(address => address.includes('/runs/6/')), 'only the world workflows are read');
});

test("the group workflow's release job builds each planned part and keeps it under its prebuilt name", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'default', 'group.yml'), 'utf8'));
  assert.equal(workflow.jobs.plan.outputs.release, '${{ steps.plan.outputs.release }}');
  assert.equal(workflow.jobs.plan.outputs['release-tag'], '${{ steps.plan.outputs.release-tag }}');
  const job = workflow.jobs.release;
  assert.equal(job.if, "needs.plan.outputs.release != ''");
  assert.equal(job['runs-on'], "${{ matrix.runner == 'windows-latest' && 'world-build' || matrix.runner }}");
  assert.equal(job.name, 'release (${{ matrix.toolchain }}, ${{ matrix.target || matrix.runner }})');
  const build = job.steps.find(step => step.run === 'node _ci/suites/release/world-release.mjs build');
  assert.equal(build.env.VERSION, '${{ needs.plan.outputs.release-tag }}');
  assert.equal(build.env.RELEASE_PART, '${{ matrix.id }}');
  assert.equal(build.env.GROUP, '${{ inputs.group }}');
  const upload = job.steps.find(step => step.uses === 'forgejo/upload-artifact@v4');
  assert.equal(upload.with.name, '${{ steps.build.outputs.artifact }}');
  assert.equal(upload.with.path, 'dist/*');
  assert.equal(upload.with['if-no-files-found'], 'error');
  // The release's own build job sets up the same; this job must too (release/ci.yml build).
  const release = YAML.parse(fs.readFileSync(path.join(suites, 'release', 'ci.yml'), 'utf8')).jobs.build;
  const actions = steps => steps.map(step => step.uses).filter(uses => uses?.startsWith('./_ci/actions/') && !['./_ci/actions/setup-node', './_ci/actions/setup-python'].includes(uses));
  // Less the steps that stop a failed batch, which a release run has no batch to stop (PIPT-124),
  // and the world's records for Ammon's checkout, which no batch builds (ORD-1155).
  const own = steps => steps.filter(step => step.id !== 'forgejo-stop');
  const batched = steps => actions(steps).filter(uses => uses !== './_ci/actions/world-checkout');
  assert.deepEqual(actions(own(job.steps)), batched(release.steps));
});

// PIPT-123: a world root's Windows builds ask for the world's runner; any other repository's for any.
test("a world root's Windows builds ask for the runner that keeps its warm folders", async () => {
  const {windowsRunner, worldRunner} = await import('../world.mjs');
  assert.equal(worldRunner, 'world-build');
  assert.equal(windowsRunner('[package]\nname = "ordos"\n[package.metadata.anvil]\nworld = true\n'), 'world-build');
  assert.equal(windowsRunner('[package]\nname = "kb"\n'), 'windows-latest');
  assert.equal(windowsRunner(null), 'windows-latest');
});

// PIPT-124: every job of a world batch ends, on a failure, by cancelling its run.
test('a failed world batch cancels its own run, from every job', async () => {
  const {cancelURL} = await import('../stop-run.mjs');
  assert.equal(cancelURL({GITHUB_REPOSITORY: 'ordos/ordos', GITHUB_RUN_ID: '19347', GITHUB_SERVER_URL: 'https://forgejo.romaine.life'}), 'https://forgejo.romaine.life/api/v1/repos/ordos/ordos/actions/runs/19347/cancel');
  assert.throws(() => cancelURL({}), /runs in a job/);
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'default', 'group.yml'), 'utf8'));
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === 'plan') continue;
    const [token, stop] = job.steps.slice(-2);
    assert.deepEqual([token.id, token.uses, token.with.access, token.if], ['forgejo-stop', './_ci/actions/forgejo-token', 'write', "failure() && needs.plan.outputs.world != ''"], name);
    assert.deepEqual([stop.run, stop.if, stop.env.TOKEN], ['node _ci/suites/stop-run.mjs', "failure() && needs.plan.outputs.world != ''", '${{ steps.forgejo-stop.outputs.token }}'], name);
  }
});
