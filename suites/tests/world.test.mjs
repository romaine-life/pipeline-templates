import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {config} from '../config.mjs';
import {suites} from '../lib.mjs';
import {suiteScope, worldReaders} from '../inputs.mjs';
import {declaresWorld, lockRepositories, worldOf} from '../world.mjs';

const base = 'https://forgejo.romaine.life';
const rootToml = '[package]\nname = "ordos"\nversion = "0.1.0"\n\n[package.metadata.anvil]\nworld = true\n';
const plainToml = '[package]\nname = "tool"\nversion = "0.1.0"\n';
const lock = `version = 4

[[package]]
name = "ordos"
version = "0.1.0"

[[package]]
name = "tuner"
version = "0.1.5"
source = "git+https://forgejo.romaine.life/ix/tuner#${'a'.repeat(40)}"

[[package]]
name = "music-core"
version = "0.2.0"
source = "git+https://forgejo.romaine.life/ix/Music-Core.git?branch=main#${'b'.repeat(40)}"

[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "elsewhere"
version = "0.1.0"
source = "git+https://github.com/someone/elsewhere#${'c'.repeat(40)}"
`;

test('a root declares its world in its manifest', () => {
  assert.equal(declaresWorld(rootToml), true);
  assert.equal(declaresWorld(plainToml), false);
  assert.equal(declaresWorld('[package.metadata.anvil]\nworld = "yes"\n'), false);
  assert.equal(declaresWorld(null), false);
  assert.equal(declaresWorld('not = [toml'), false);
});

test("a world's members are the repositories of ours its Cargo.lock takes by git", () => {
  assert.deepEqual(lockRepositories(lock, base), ['ix/music-core', 'ix/tuner']);
});

// A fake Forgejo: the search returns repositories, two to a page as a capped server would (the
// code asks for 50 and stops on a short page, so a page of 50 is simulated by a full one).
function fake(repos, files) {
  const asked = [];
  const get = async (url, {token, allow404, text} = {}) => {
    asked.push(url);
    assert.equal(token, 'read');
    const u = new URL(url);
    if (u.pathname === '/api/v1/repos/search') {
      assert.equal(u.searchParams.get('q'), 'anvil-cargo');
      assert.equal(u.searchParams.get('topic'), 'true');
      const page = Number(u.searchParams.get('page'));
      return {ok: true, data: page === 1 ? repos : []};
    }
    const m = u.pathname.match(/^\/api\/v1\/repos\/([^/]+\/[^/]+)\/raw\/(.+)$/);
    assert.ok(m, url);
    assert.ok(allow404 && text);
    // No ref: Forgejo's default branch, which a launcher's named root is read at.
    return files[`${m[1]}@${u.searchParams.get('ref') ?? 'default'}/${m[2]}`] ?? null;
  };
  return {get, asked};
}
const repo = (full, topics = ['anvil-cargo'], extra = {}) => ({full_name: full, owner: {login: full.split('/')[0]}, default_branch: 'main', topics, ...extra});

test('a member is found through the root, read as anvil reads it', async () => {
  const {get} = fake([repo('ix/tuner'), repo('ordos/ordos'), repo('romaine-life/tool')],
    {'ordos/ordos@main/Cargo.toml': rootToml, 'ordos/ordos@main/Cargo.lock': lock, 'romaine-life/tool@main/Cargo.toml': plainToml, 'ix/tuner@main/Cargo.toml': plainToml});
  const log = () => {};
  assert.equal(await worldOf('ix/tuner', {token: 'read', get, base, log}), 'ordos/ordos');
  assert.equal(await worldOf('ix/music-core', {token: 'read', get, base, log}), 'ordos/ordos');
  // The root names itself: its pull requests are checked in its world's batch too (PIPT-120).
  assert.equal(await worldOf('ordos/ordos', {token: 'read', get, base, log}), 'ordos/ordos');
  assert.equal(await worldOf('romaine-life/tool', {token: 'read', get, base, log}), '');
});

test('only a live repository of ours carrying anvil-cargo can be a root', async () => {
  const files = {'ordos/ordos@main/Cargo.toml': rootToml, 'ordos/ordos@main/Cargo.lock': lock};
  for (const root of [repo('ordos/ordos', ['ci-rust']), repo('ordos/ordos', ['anvil-cargo'], {archived: true}), repo('ordos/ordos', ['anvil-cargo'], {mirror: true}), {...repo('ordos/ordos'), owner: {login: 'stranger'}}]) {
    const {get} = fake([root], files);
    assert.equal(await worldOf('ordos/tuner', {token: 'read', get, base, log: () => {}}), '');
  }
});

// A launcher (PIPT-125) names the root holding the world's lock, which keeps no Cargo.toml, so the
// search never finds it: its members are read from that root's lock, and the launcher's own pull
// requests are checked in its world, as the root's are. ix/launcher names ix/ix (ORD-84 found
// every scope failing when only the launcher's own, absent, lock was read).
test("a launcher's world is the root it names, whose Cargo.lock lists the members", async () => {
  const launcherToml = '[package]\nname = "ordos"\n\n[package.metadata.anvil]\nworld = "ix/ix"\n';
  const {get} = fake([repo('ix/tuner'), repo('ix/launcher'), repo('romaine-life/tool')],
    {'ix/launcher@main/Cargo.toml': launcherToml, 'ix/ix@default/Cargo.lock': lock, 'romaine-life/tool@main/Cargo.toml': plainToml, 'ix/tuner@main/Cargo.toml': plainToml});
  const log = () => {};
  assert.equal(await worldOf('ix/tuner', {token: 'read', get, base, log}), 'ix/ix');
  assert.equal(await worldOf('IX/Music-Core', {token: 'read', get, base, log}), 'ix/ix');
  assert.equal(await worldOf('ix/launcher', {token: 'read', get, base, log}), 'ix/ix');
  assert.equal(await worldOf('ix/ix', {token: 'read', get, base, log}), 'ix/ix');
  assert.equal(await worldOf('romaine-life/tool', {token: 'read', get, base, log}), '');
  const bare = fake([repo('ix/launcher')], {'ix/launcher@main/Cargo.toml': launcherToml});
  await assert.rejects(worldOf('ix/tuner', {token: 'read', get: bare.get, base, log}), /ix\/launcher names ix\/ix as its world, which keeps no Cargo.lock/);
});

test('a root that keeps no Cargo.lock fails the scope rather than testing as though outside', async () => {
  const {get} = fake([repo('ordos/ordos')], {'ordos/ordos@main/Cargo.toml': rootToml});
  await assert.rejects(worldOf('ordos/tuner', {token: 'read', get, base, log: () => {}}), /keeps no Cargo.lock/);
});

test("a world member's rust suite builds and tests nothing of its own; outside a world it is unchanged", async () => {
  const scope = async (cfg, world) => (await suiteScope('rust', {cfg, files: ['Cargo.toml', 'src/lib.rs'], base: 'HEAD', repository: 'ordos/tuner', world, passed: () => false})).outputs;
  const jobs = outputs => [outputs.world, outputs['test-linux'], outputs['test-windows'], outputs['service-test'], outputs.format];
  const both = config('ordos/tuner', ['ci-rust', 'rust-test-linux', 'rust-test-windows'], {files: [], read: () => null});
  assert.deepEqual(jobs(await scope(both, '')), ['', 'true', 'true', 'false', 'true']);
  assert.deepEqual(jobs(await scope(both, 'ordos/ordos')), ['ordos/ordos', 'false', 'false', 'false', 'true']);
  const services = config('ordos/kb', ['ci-rust', 'service-postgres'], {files: [], read: () => null});
  assert.deepEqual(jobs(await scope(services, '')), ['', 'false', 'false', 'true', 'true']);
  assert.deepEqual(jobs(await scope(services, 'ordos/ordos')), ['ordos/ordos', 'false', 'false', 'false', 'true']);
});

test("a world member's pull request builds no release of its own; its merge's release still builds", async () => {
  const auth = config('ordos/auth', ['ci-release', 'ci-rust', 'release-rust', 'rust-build-windows-amd64'], {files: [], read: () => null});
  const scope = async (world, event) => (await suiteScope('release', {cfg: auth, files: ['Cargo.toml', 'src/main.rs'], base: 'HEAD', repository: 'ordos/auth', event, world, passed: () => false})).outputs;
  const outside = await scope('', 'pull_request');
  assert.equal(outside.build, 'true');
  const inside = await scope('ordos/ordos', 'pull_request');
  assert.deepEqual([inside.world, inside.build, inside.package], ['ordos/ordos', 'false', 'false']);
  // A push (the batch's landing) releases as before, world or not.
  assert.equal((await scope('ordos/ordos', 'push')).build, outside.build);
});

test("a world member's pull request builds no image of its own; its merge's release still builds it", async () => {
  const tuimail = config('ordos/tuimail', ['ci-cluster-service', 'ci-release', 'ci-rust', 'cluster-image', 'release-module'], {files: [], read: () => null});
  const scope = async (world, event) => (await suiteScope('cluster-service', {cfg: tuimail, files: ['Dockerfile', 'k8s/deployment.yaml', 'ci/smoke/run.sh'], base: 'HEAD', repository: 'ordos/tuimail', event, world, passed: () => false})).outputs;
  const outside = await scope('', 'pull_request');
  assert.deepEqual([outside.image, outside.manifests], ['true', 'true']);
  const inside = await scope('ordos/ordos', 'pull_request');
  // check-manifests builds nothing, so it still runs.
  assert.deepEqual([inside.world, inside.image, inside.smoke, inside.manifests], ['ordos/ordos', 'false', 'false', 'true']);
  assert.equal((await scope('ordos/ordos', 'push')).image, outside.image);
});

test("the cluster-service suite's scope job reads world membership with a read token on a pull request", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'cluster-service', 'ci.yml'), 'utf8')), scope = workflow.jobs.scope;
  const at = id => scope.steps.findIndex(step => step.id === id);
  assert.ok(at('forgejo-read') >= 0 && at('forgejo-read') < at('scope'));
  assert.deepEqual(scope.steps[at('forgejo-read')], {id: 'forgejo-read', if: "github.event_name == 'pull_request'", uses: './_ci/actions/forgejo-token', with: {access: 'read'}});
  assert.equal(scope.steps[at('scope')].env.READ_TOKEN, "${{ github.event_name == 'pull_request' && steps.forgejo-read.outputs.token || '' }}");
  assert.equal(scope.outputs.world, '${{ steps.scope.outputs.world }}');
  assert.ok(worldReaders.includes('cluster-service'));
});
