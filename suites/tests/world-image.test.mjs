import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {parseGroup} from '../go/group.mjs';
import {artifactName, batchOf, findWorldImage, lockChanges, marker, planOutputs, prepare} from '../cluster-service/world-image.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const tuimailTopics = ['anvil-cargo', 'ci-cluster-service', 'ci-release', 'ci-rust', 'cluster-image', 'release-module'];
// A world batch's group: ordos built with tuimail's and netclient's crates at their batch commits.
const world = (change = {}) => ({
  version: 3, repo: 'ordos/ordos', sha: sha(1),
  libraries: [
    {repo: 'ordos/tuimail', sha: sha(2), module: 'forgejo.romaine.life/ix/tuimail#tuimail', dir: '', kind: 'cargo'},
    {repo: 'ordos/netclient', sha: sha(3), module: 'forgejo.romaine.life/ix/netclient#netclient', dir: '', kind: 'cargo'},
  ],
  members: [{repo: 'ordos/ordos', sha: sha(1), topics: ['ci-rust'], modules: [{path: 'forgejo.romaine.life/ix/ix#ordos', dir: '', kind: 'cargo', root: ''}]}],
  images: [
    {repo: 'ordos/tuimail', sha: sha(2), tag: 'v0.2.11', topics: tuimailTopics},
    {repo: 'ordos/netclient', sha: sha(3), tag: 'v0.1.4', topics: ['anvil-cargo', 'ci-rust', 'release-module']},
  ],
  ...change,
});

test("a version 3 group names the images a world batch builds, each a library's repository at its commit", () => {
  assert.equal(parseGroup(JSON.stringify(world())).images.length, 2);
  const {images, ...without} = world();
  assert.equal(parseGroup(JSON.stringify(without)).images, undefined, 'a group without images is as before');
  const refused = (change, why) => assert.throws(() => parseGroup(JSON.stringify(world(change))), why);
  refused({images: [{repo: 'ordos/kb', sha: sha(4), tag: 'v1.0.0', topics: []}]}, /holds no library of the group/);
  refused({images: [{repo: 'ordos/tuimail', sha: sha(9), tag: 'v1.0.0', topics: []}]}, /is at 2{40} in the group/);
  refused({images: [{repo: 'ordos/tuimail', sha: sha(2), tag: 'main', topics: []}]}, /isn't a release tag/);
  refused({images: [{repo: 'ordos/tuimail', sha: sha(2), tag: 'v1.0.0', topics: [], extra: 1}]}, /unknown field extra/);
  refused({images: [{repo: 'ordos/tuimail', sha: sha(2), tag: 'v1', topics: []}, {repo: 'ordos/tuimail', sha: sha(2), tag: 'v1', topics: []}]}, /two images entries/);
  refused({images: {}}, /must be a list/);
  assert.throws(() => parseGroup(JSON.stringify({...world(), version: 2, libraries: world().libraries.map(({kind, module, ...rest}) => ({...rest, module: module.split('#')[0]})),
    members: [{repo: 'ordos/ordos', sha: sha(1), topics: [], modules: [{path: 'forgejo.romaine.life/ix/ix', dir: ''}]}]})), /version 3 group's/);
});

test("the plan builds only the images of members carrying cluster-image, and attests each in its log", () => {
  const lines = [];
  const {images} = planOutputs(parseGroup(JSON.stringify(world())), '12', line => lines.push(line));
  assert.deepEqual(JSON.parse(images), {include: [{repo: 'ordos/tuimail', artifact: 'world-image-ordos-tuimail'}]});
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(marker));
  assert.deepEqual(JSON.parse(lines[0].slice(marker.length)), {batch: 12, root: 'ordos/ordos', rootSha: sha(1), repo: 'ordos/tuimail', commit: sha(2), tag: 'v0.2.11'});
  const {images: none, ...rest} = world();
  assert.equal(planOutputs(parseGroup(JSON.stringify(rest)), '3', () => {}).images, '');
});

test("the group workflow's image job builds each planned image and keeps it under its artifact's name", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'default', 'group.yml'), 'utf8'));
  assert.equal(workflow.jobs.plan.outputs.images, '${{ steps.plan.outputs.images }}');
  const job = workflow.jobs.image;
  // Off until a batch's image can fetch the batch's commits (ORD-48): see the job's comment.
  assert.equal(job.if, "false && needs.plan.outputs.images != ''");
  assert.equal(job.strategy.matrix, `\${{ fromJSON(needs.plan.outputs.images || '{"include":[{"repo":"","artifact":""}]}') }}`);
  const runs = job.steps.map(step => step.run).filter(Boolean);
  assert.ok(runs.indexOf('node _ci/suites/cluster-service/world-image.mjs prepare') < runs.indexOf('node _ci/suites/cluster-service/world-image.mjs build'));
  const upload = job.steps.find(step => step.uses === 'forgejo/upload-artifact@v4');
  assert.equal(upload.with.name, '${{ matrix.artifact }}');
  assert.equal(upload.with.path, '${{ steps.prepare.outputs.dir }}/.ci-image/');
  assert.equal(upload.with['if-no-files-found'], 'error');
});

test("a batch commit's trailer names its root and batch", () => {
  assert.deepEqual(batchOf('HEAD', () => 'ordos/ordos#12\n'), {root: 'ordos/ordos', batch: 12});
  assert.equal(batchOf('HEAD', () => ''), null);
  assert.equal(batchOf('HEAD', () => 'not a batch'), null);
  assert.equal(batchOf('HEAD', () => { throw new Error('no git'); }), null);
});

test("what the root's lock changes in a member's is said package by package", () => {
  const before = '[[package]]\nname = "serde"\nversion = "1.0.1"\nsource = "registry+x"\n\n[[package]]\nname = "old"\nversion = "0.1.0"\nsource = "registry+x"\n\n[[package]]\nname = "netclient"\nversion = "0.1.3"\nsource = "git+https://f/ordos/netclient#aaaaaaaaaaaaaaaa"\n';
  const after = '[[package]]\nname = "serde"\nversion = "1.0.2"\nsource = "registry+x"\n\n[[package]]\nname = "netclient"\nversion = "0.1.4"\nsource = "git+https://f/ordos/netclient#bbbbbbbbbbbbbbbb"\n\n[[package]]\nname = "new"\nversion = "2.0.0"\nsource = "registry+x"\n';
  assert.deepEqual(lockChanges(before, after), ['netclient 0.1.3#aaaaaaaaaaaa -> 0.1.4#bbbbbbbbbbbb', 'new (new) -> 2.0.0', 'old 0.1.0 -> (gone)', 'serde 1.0.1 -> 1.0.2']);
  assert.deepEqual(lockChanges(before, before), []);
});

// The root's runs as Forgejo lists them, and the plan job's log lines.
function fakeRoot({runs, proofs = {}, artifacts = {}, jobs = {}}) {
  const seen = [];
  const get = async (address, options = {}) => {
    seen.push(address);
    const url = new URL(address);
    let match;
    if (url.pathname.endsWith('/actions/runs')) return {workflow_runs: Number(url.searchParams.get('page')) === 1 ? runs : []};
    if ((match = /\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname))) return jobs[match[1]] ?? [{id: Number(match[1]) * 10, name: 'plan', status: 'success'}];
    if ((match = /\/actions\/jobs\/(\d+)\/logs$/.exec(url.pathname))) return (proofs[Number(match[1]) / 10] || []).map(proof => JSON.stringify({content: marker + JSON.stringify(proof)})).join('\n');
    if ((match = /\/actions\/runs\/(\d+)\/artifacts$/.exec(url.pathname))) return artifacts[match[1]] ?? [];
    throw new Error(`unexpected ${address} ${JSON.stringify(options)}`);
  };
  return {get, seen};
}
const dispatched = (id, extra = {}) => ({id, workflow_id: 'default/group.yml', event: '', trigger_event: 'workflow_dispatch', trigger_user: {login: 'merge-queue'}, ...extra});
const proof = (change = {}) => ({batch: 12, root: 'ordos/ordos', rootSha: sha(1), repo: 'ordos/tuimail', commit: sha(2), tag: 'v0.2.11', ...change});
const kept = id => [{id, name: 'world-image-ordos-tuimail', expired: false, expires_at: new Date(Date.now() + 3 * 86400e3).toISOString()}];
const find = (fake, extra = {}) => findWorldImage({source: {root: 'ordos/ordos', batch: 12}, repository: 'ordos/tuimail', sha: sha(2), version: 'v0.2.11',
  token: 'read', server: 'https://forgejo.example', get: fake.get, probe: async () => true, log: () => {}, ...extra});

test("a member's release publishes the image its batch's run built of this exact commit and tag", async () => {
  const fake = fakeRoot({
    runs: [dispatched(7), dispatched(8, {trigger_user: {login: 'nelson'}}), dispatched(9, {trigger_event: 'push', event: 'push'}), dispatched(6, {workflow_id: 'rust/ci.yml'}), dispatched(5)],
    // Run 7 is another batch's, and 9's and 8's aren't anvil's dispatches; 5 is the batch's.
    proofs: {7: [proof({batch: 13})], 8: [proof()], 9: [proof()], 5: [proof(), proof({repo: 'ordos/kb'})]},
    artifacts: {5: kept(55)},
  });
  const found = await find(fake);
  assert.deepEqual([found.run, found.artifact.id, found.url, found.token, found.batch, found.root], [5, 55, 'https://forgejo.example/api/v1/repos/ordos/ordos', 'read', 12, 'ordos/ordos']);
  assert.ok(!fake.seen.some(address => address.includes('/runs/8/') || address.includes('/runs/9/') || address.includes('/runs/6/')), 'only anvil dispatches of the group workflow are read');
  // Forgejo is asked for the group workflow's runs alone, not the root's newest.
  assert.ok(fake.seen.filter(address => address.includes('/actions/runs?')).every(address => new URL(address).searchParams.get('workflow_id') === 'default/group.yml'));
});

test("a release builds when no batch run attests its commit and tag, or the run keeps no image", async () => {
  const runs = [dispatched(5)];
  assert.equal(await find(fakeRoot({runs, proofs: {5: [proof({commit: sha(4)})]}, artifacts: {5: kept(55)}})), null, 'another commit');
  assert.equal(await find(fakeRoot({runs, proofs: {5: [proof({tag: 'v0.2.12'})]}, artifacts: {5: kept(55)}})), null, 'another tag');
  assert.equal(await find(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: []}})), null, 'no image kept');
  assert.equal(await find(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}, jobs: {5: [{id: 50, name: 'plan', status: 'failure'}]}})), null, 'a failed plan');
  assert.equal(await find(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}}), {token: ''}), null, 'no read token');
  assert.equal(await findWorldImage({source: null}), null);
  await assert.rejects(find(fakeRoot({runs, proofs: {5: [proof()]}, artifacts: {5: kept(55)}}), {probe: async () => false}), /can't be downloaded with a read token/);
});

const git = (args, cwd) => {
  const result = spawnSync('git', args, {cwd, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

test("prepare clones the member at its batch commit and puts the root's lock in its place", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'world-image-'));
  try {
    // The member's repository, served as Forgejo would be: <server>/<owner>/<name>.git.
    const served = path.join(root, 'served', 'ordos', 'tuimail.git'), work = path.join(root, 'work');
    fs.mkdirSync(work, {recursive: true});
    git(['init', '-q', '-b', 'main', work]);
    fs.writeFileSync(path.join(work, 'Cargo.lock'), '[[package]]\nname = "serde"\nversion = "1.0.1"\nsource = "registry+x"\n');
    git(['add', '.'], work);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'], work);
    const commit = git(['rev-parse', 'HEAD'], work);
    git(['clone', '-q', '--bare', work, served]);
    const checkout = path.join(root, 'checkout');
    fs.mkdirSync(checkout);
    fs.writeFileSync(path.join(checkout, 'Cargo.lock'), '[[package]]\nname = "serde"\nversion = "1.0.2"\nsource = "registry+x"\n');
    const group = parseGroup(JSON.stringify(world({libraries: [world().libraries[0], world().libraries[1]].map(entry => entry.repo === 'ordos/tuimail' ? {...entry, sha: commit} : entry),
      images: [{...world().images[0], sha: commit}]})));
    const lines = [], refits = [];
    const {dir} = await prepare(group, 'ordos/tuimail', {root: checkout, env: {...process.env, TOKEN: 'read', GITHUB_SERVER_URL: `file://${path.join(root, 'served').split(path.sep).join('/')}`},
      cargo: folder => refits.push(folder), log: line => lines.push(line)});
    assert.equal(git(['rev-parse', 'HEAD'], dir), commit);
    assert.equal(fs.readFileSync(path.join(dir, 'Cargo.lock'), 'utf8'), fs.readFileSync(path.join(checkout, 'Cargo.lock'), 'utf8'));
    assert.deepEqual(refits, [dir]);
    assert.match(lines.at(-1), /differs from its own in 1 package\(s\):\n {2}serde 1\.0\.1 -> 1\.0\.2/);
    assert.equal(artifactName('Ordos/Tui.Mail'), 'world-image-ordos-tui.mail');
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
