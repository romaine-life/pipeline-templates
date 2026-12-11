import test from 'node:test';
import assert from 'node:assert/strict';
import {config, suitesOf, validate} from '../config.mjs';
import {currentTopics, isSettingTopic, ownedRepositories, resolve, settingTopics, validTopic} from '../topics.mjs';
import {checkVariants} from '../fingerprints.mjs';
import {serviceImages, testToolDefs} from '../conventions.mjs';
import {rustTargets} from '../layout.mjs';
import {missingPins, upkeep} from '../upkeep.mjs';

test('unknown settings and unsafe paths fail visibly', () => {
  for (const bad of [{}, {suites: ['nope']}, {suites: ['default']}, {suites: ['go', 'go']}, {suites: [], go: {command: 'whatever'}},
    {suites: [], inputs: {'go.test': ['assets/**']}}, {suites: [], go: {platforms: ['windows-latest']}}, {suites: [], release: {app: true}},
    {suites: ['release'], release: {prefix: 'v0.1'}}, {suites: ['tofu'], tofu: {version: '1.9.0'}}, {suites: ['docs'], docs: {required: ['INDEX.md']}}, {suites: ['web-app'], web: {node: '22'}},
    {suites: ['cluster-service'], cluster: {image: 'forgejo.romaine.life/o/app'}}, {suites: ['web-app'], web: {pinFile: 'k8s/values.yaml'}},
    {suites: ['web-app'], topics: ['web-static', 'web-image']}, {suites: ['python'], nas: true}, {suites: ['go'], applier: 'avatars/home'},
    {suites: ['go'], topics: ['applier-avatars']}, {suites: ['go'], topics: ['applier-Avatars.home']}, {suites: ['go'], topics: ['applier-avatars/home']},
    {suites: ['python'], topics: ['applier-homesvc.nas']}, {suites: ['python'], topics: ['applier-avatars.home', 'nas']},
    {suites: ['go'], topics: ['applier-avatars.home', 'applier-other.home']}]) {
    assert.throws(() => validate(bad), JSON.stringify(bad));
  }
  assert.deepEqual(validate({suites: ['go'], topics: ['go-test-windows', 'go-test-linux']}).suites, ['go']);
  // A release reaches the PCs through at-update (app); home-sync installs no release, so its
  // old topic is no setting (AHT-231).
  assert.deepEqual(validate({suites: ['go', 'release'], topics: ['release-go', 'app']}, 'romaine-life/probe').topics, ['release-go', 'app']);
  assert.throws(() => validate({suites: ['go', 'release'], topics: ['release-go', 'home-sync']}, 'romaine-life/probe'), /topics must name each setting topic once/);
  // nas: homesvc on the NAS applies the repo's merged default branch (AHT-177).
  assert.deepEqual(validate({suites: ['python'], topics: ['nas']}).topics, ['nas']);
  // applier-<service>.<where>: another service applies the repo and reports so as that source (AVATARS-6).
  assert.deepEqual(validate({suites: ['go', 'release'], topics: ['applier-avatars.home', 'release-module']}).topics, ['applier-avatars.home', 'release-module']);
  // infra-bootstrap's list sets them as it does the suites' settings, of which they select none.
  assert.ok(isSettingTopic('nas') && isSettingTopic('applier-avatars.home') && !isSettingTopic('applier-avatars'));
  assert.deepEqual(resolve({suites: ['go']}, ['nas', 'applier-avatars.home', 'go-race']), {suites: ['go'], go: {race: ['./...']}, topics: ['go-race']});
  // anvil-cargo is merge-queue's alone (its crates join anvil's graph): known, so a repository
  // carrying it passes, and it turns on no suite setting.
  assert.deepEqual(validate({suites: ['rust', 'release'], topics: ['release-module', 'anvil-cargo']}).topics, ['release-module', 'anvil-cargo']);
  assert.deepEqual(resolve({suites: ['rust']}, ['anvil-cargo']), {suites: ['rust'], topics: ['anvil-cargo']});
});

test("setting topics are Forgejo topics, never a suite, and a repository's settings are only them", () => {
  for (const topic of settingTopics) assert.ok(validTopic(topic) && !topic.startsWith('ci-'), topic);
  for (const topics of [['ci-go'], ['game'], ['go-race', 'go-race'], 'go-race']) assert.throws(() => validate({suites: ['go'], topics}), JSON.stringify(topics));
  assert.throws(() => validate({suites: ['go'], topics: settingTopics.slice(0, 25)}), /25 topics/);
});

test('a selected value comes only from its topic', () => {
  const image = `artifacts.home.romaine.life/dockerhub/library/postgres:17@sha256:${'a'.repeat(64)}`;
  validate({suites: ['go'], topics: ['service-postgres']});
  for (const bad of [{suites: ['go'], topics: ['service-postgres'], service: {postgres: image}},
    {suites: ['release'], topics: ['release-rust', 'rust-build-linux-amd64'], release: {rustTargets: [{target: 'x86_64-unknown-linux-gnu'}]}}]) {
    assert.throws(() => validate(bad), JSON.stringify(bad));
  }
});

test('topics select the settings the suites read', () => {
  const cfg = resolve({suites: ['cluster-service', 'go', 'release', 'rust', 'powershell']},
    ['go-test-windows', 'rust-test-linux', 'rust-test-windows', 'go-race', 'rust-audit', 'rust-typos', 'windows-powershell', 'release-rust', 'release-go',
      'version-four-part', 'rust-build-linux-amd64', 'rust-build-windows-amd64', 'game', 'ci-go']);
  assert.deepEqual(cfg.go, {platforms: ['windows-latest'], race: ['./...']});
  assert.deepEqual(cfg.rust, {platforms: ['ubuntu-latest', 'windows-latest'], lints: ['typos', 'audit']});
  assert.deepEqual(cfg.release, {toolchains: ['go', 'rust'], suffix: '.0',
    rustTargets: [{target: 'x86_64-pc-windows-msvc'}, {target: 'x86_64-unknown-linux-gnu'}]});
  assert.deepEqual(cfg.powershell, {windowsPowerShell: true});
  // app is its own setting: it turns on release.app.
  assert.deepEqual(resolve({suites: ['go', 'release']}, ['release-go', 'app']).release, {toolchains: ['go'], app: true});
  // Without cluster-image a cluster service builds no image.
  assert.deepEqual(cfg.cluster, {build: false, smoke: false});
  assert.ok(!cfg.topics.includes('game') && !cfg.topics.includes('ci-go'));
  // No topic: tests on Linux, no lints, no release builds.
  const bare = resolve({suites: ['go', 'rust', 'release']}, []);
  assert.deepEqual(bare, {suites: ['go', 'rust', 'release'], topics: []});
  assert.deepEqual(checkVariants('rust', bare).map(c => c.key), ['rust.format/ubuntu-latest', 'rust.test/ubuntu-latest']);
  // A joined image beside an external part alone: its package check (the image's) is a check of its own to reuse.
  const runner = resolve({suites: ['cluster-service', 'release']}, ['cluster-image', 'release-external'], 'o/runner');
  assert.deepEqual(checkVariants('release', runner).map(c => c.key), ['release.package/ubuntu-latest']);
  assert.deepEqual(checkVariants('cluster-service', runner).map(c => c.key), ['cluster-service.manifests/ubuntu-latest']);
  assert.deepEqual(checkVariants('release', resolve({suites: ['release']}, ['release-external'], 'o/part')).map(c => c.key), []);
  // An app's manifest is a check of its own; at-update reads no other repository's (PIPT-72).
  assert.deepEqual(checkVariants('release', resolve({suites: ['release']}, ['release-go', 'app'], 'o/app')).map(c => c.key), ['release.package/ubuntu-latest', 'release.manifest/ubuntu-latest']);
  // An image, its registry sign-in and a Static Web App are named for the repository.
  const named = resolve({suites: ['cluster-service', 'web-app']}, ['cluster-image', 'web-image'], 'o/app');
  assert.deepEqual(named.cluster, {image: 'forgejo.romaine.life/o/app'});
  assert.deepEqual(named.web, {image: 'romainecr.azurecr.io/app'});
  assert.deepEqual(resolve({suites: ['web-app']}, ['web-static'], 'o/site').web, {staticApp: 'site-app', resourceGroup: 'site-rg'});
});

test('a repository runs the suites and settings its own topics name, and one with none runs no suite', () => {
  const saved = process.env.CI_TOPICS;
  try {
    // Its ci- topics are its suites; default always runs, and a topic naming no suite is none.
    assert.deepEqual(suitesOf(['game', 'ci-release', 'ci-go', 'ci-default', 'ci-nope', 'go-race']), ['go', 'release']);
    assert.deepEqual(config('o/one', ['ci-go', 'go-test-windows', 'game']).go.platforms, ['windows-latest']);
    assert.deepEqual(config('o/one', ['ci-go']).suites, ['go']);
    assert.equal(config('o/one', ['ci-go']).go, undefined);
    delete process.env.CI_TOPICS;
    assert.throws(() => config('o/one'), /topics weren't read/);
    process.env.CI_TOPICS = '["ci-go","go-test-windows","go-test-linux"]';
    assert.deepEqual(config('o/one').go.platforms, ['ubuntu-latest', 'windows-latest']);
    // No ci- or setting topic: no suite and no settings.
    assert.deepEqual(config('o/other', ['game']), {suites: []});
    // What a repository carries must hold, so a suite fails a combination that can't run.
    assert.throws(() => config('o/one', ['ci-web-app', 'web-static', 'web-image']), /not both/);
    assert.throws(() => config('o/one', ['ci-python', 'nas', 'applier-avatars.home']), /carries nas/);
    assert.throws(() => currentTopics('{"go-race":true}'), /JSON list/);
  } finally {
    if (saved === undefined) delete process.env.CI_TOPICS; else process.env.CI_TOPICS = saved;
  }
});

// A service- topic starts its service from the one image every repository's tests use.
test("the tests' services are the convention's images, as the topics select them", () => {
  assert.equal(resolve({suites: ['go']}, []).service, undefined);
  assert.deepEqual(resolve({suites: ['go']}, ['service-postgres', 'service-greenmail']).service, {postgres: serviceImages.postgres, greenmail: serviceImages.greenmail});
  for (const image of Object.values(serviceImages)) assert.match(image, /^artifacts\.home\.romaine\.life\/[\w./:-]+@sha256:[0-9a-f]{64}$/);
  assert.throws(() => validate({suites: ['go'], topics: ['service-postgres'], service: {postgres: serviceImages.postgres}}), /unknown field service/);
});

test("a Rust release target's values are the repository's Cargo.toml's", () => {
  const targets = (...names) => names.map(target => ({target}));
  const linux = 'x86_64-unknown-linux-gnu', arm = 'aarch64-unknown-linux-gnu', windows = 'x86_64-pc-windows-msvc';
  const workspace = values => `[workspace]
members = ["a"]
${Object.entries(values).map(([target, body]) => `[workspace.metadata.pipeline-templates.targets.${target}]
${body}
`).join('')}`;
  assert.deepEqual(rustTargets(targets(linux, windows), null), targets(linux, windows));
  assert.deepEqual(rustTargets(targets(linux, windows), workspace({[linux]: 'package = "spotify_player_session"', [windows]: 'package = "spotify_player"'})),
    [{target: linux, package: 'spotify_player_session'}, {target: windows, package: 'spotify_player'}]);
  assert.deepEqual(rustTargets(targets(windows), workspace({[windows]: 'features = ["custom-protocol"]'})), [{target: windows, features: ['custom-protocol']}]);
  assert.deepEqual(rustTargets(targets(linux, arm), `[package]
name = "a"
[package.metadata.pipeline-templates.targets.${arm}]
glibc = "2.35"
`),
    [{target: linux}, {target: arm, glibc: '2.35'}]);
  for (const [list, text] of [[targets(arm), null], [targets(linux), workspace({[windows]: 'package = "a"'})],
    [targets(windows), workspace({[windows]: 'glibc = "2.35"'})], [targets(linux), workspace({[linux]: 'glibc = "latest"'})],
    [targets(linux), workspace({[linux]: 'strip = true'})], [targets(linux), workspace({[linux]: 'package = ""'})],
    [targets(linux), workspace({[linux]: 'package = "a b"'})], [targets(linux), workspace({[linux]: 'features = "a"'})]]) {
    assert.throws(() => rustTargets(list, text), text || 'no Cargo.toml');
  }
});

test("Suite upkeep takes a latest download's first pin when its lock doesn't exist yet", () => {
  const list = JSON.stringify([
    {latest: 'https://artifacts.home.romaine.life/general/x/a-latest.7z', lock: 'release/a.lock', extract: '*/a.exe', destination: 'dist/a.exe'},
    {latest: 'https://artifacts.home.romaine.life/general/x/a-latest.7z', lock: 'release/a.lock', extract: '*/b.dat', destination: 'dist/b.dat'},
    {url: 'https://artifacts.home.romaine.life/general/y.zip', sha256: '0'.repeat(64), destination: 'dist/y.zip'}]);
  assert.deepEqual(missingPins(list, () => false), ['release/a.lock'], 'one lock, named once; a pinned download has none');
  assert.deepEqual(missingPins(list, lock => lock === 'release/a.lock'), [], 'a pin that exists is left to the hand-run take-up');
  assert.deepEqual(missingPins('', () => false), [], 'no release/dependencies.json');
  assert.deepEqual(missingPins('{', () => false), [], 'an unreadable list is the release check\'s to fail');
});

test('Suite upkeep reads only what each repository carries: a gone CI_SUITES_REF goes back to main, and a release takes its first pin', async () => {
  const owned = (name, topics, more = {}) => ({full_name: name, owner: {login: 'romaine-life'}, topics, default_branch: 'main', ...more});
  const repos = [
    owned('romaine-life/piloted', ['ci-go']),
    owned('romaine-life/pinned', ['ci-release', 'release-rust']),
    owned('romaine-life/fresh', ['ci-release'], {empty: true}),
    owned('romaine-life/off-ci', ['game']),
  ];
  const list = Buffer.from(JSON.stringify([{latest: 'https://artifacts.home.romaine.life/general/x/a-latest.7z', lock: 'release/a.lock', destination: 'dist/a.exe'}])).toString('base64');
  const calls = [];
  const get = async (url, {method = 'GET'} = {}) => {
    const route = new URL(url).pathname.replace('/api/v1/repos/', '');
    calls.push(`${method} ${route}`);
    if (route === 'romaine-life/piloted/actions/variables/CI_SUITES_REF' && method === 'GET') return {data: 'gone-branch'};
    if (route.startsWith('romaine-life/pinned/contents/release/dependencies.json')) return {content: list};
    return null;
  };
  const lines = [];
  assert.equal(await upkeep('plan', {repos, get, log: line => lines.push(line)}), 2);
  assert.deepEqual(lines, ['romaine-life/piloted: CI_SUITES_REF gone-branch, a branch that no longer exists -> main',
    'romaine-life/pinned: takes its first pin (release/a.lock)', '2 change(s) to make']);
  assert.ok(calls.every(call => call.startsWith('GET ')), 'a plan changes nothing');
  assert.ok(!calls.some(call => call.includes('off-ci')), 'a repository on no suite is asked nothing');
  assert.ok(!calls.some(call => call.includes('fresh/contents')), 'an empty repository has no downloads to pin');
  calls.length = 0;
  assert.equal(await upkeep('apply', {repos, get, log: () => {}}), 2);
  assert.ok(calls.includes('DELETE romaine-life/piloted/actions/variables/CI_SUITES_REF'));
  assert.ok(calls.some(call => call.startsWith('POST romaine-life/pinned/actions/workflows/release%2Fdependencies.yml/')), 'the first pin is taken');
});

test("upkeep and take-ups act on the ix organization's repositories as on romaine-life's and nelsong6's, and no longer on ordos's (ORD-23, ORD-78)", async () => {
  const repo = (owner, name, more = {}) => ({full_name: `${owner}/${name}`, owner: {login: owner}, ...more});
  const data = [repo('romaine-life', 'kb'), repo('nelsong6', 'tuner'), repo('ix', 'sessions'), repo('ordos', 'gone'), repo('someone', 'else'), repo('ix', 'old', {archived: true})];
  const found = await ownedRepositories({token: 't', base: 'https://forgejo.example', get: async () => ({data})});
  assert.deepEqual(found.map(r => r.full_name), ['romaine-life/kb', 'nelsong6/tuner', 'ix/sessions']);
});

// A test-tool- topic sets that tool up before the Rust tests on Linux (rust/tools.mjs, ORD-45).
test("the Rust tests' tools are the convention's, as the topics select them", () => {
  assert.equal(resolve({suites: ['rust']}, []).rust?.testTools, undefined);
  assert.deepEqual(resolve({suites: ['rust']}, ['test-tool-hexdump', 'test-tool-bash']).rust.testTools, ['hexdump', 'bash']);
  // A C component's tests get them too (c/test.mjs, ORD-859); a C component without one gets none.
  assert.deepEqual(resolve({suites: ['c']}, ['test-tool-bash', 'test-tool-hexdump']).c.testTools, ['hexdump', 'bash']);
  assert.equal(resolve({suites: ['c']}, []).c.testTools, undefined);
  assert.equal(resolve({suites: ['rust']}, ['test-tool-bash']).c, undefined);
  assert.ok(isSettingTopic('test-tool-bash') && validTopic('test-tool-hexdump'));
  for (const tool of Object.values(testToolDefs)) {
    assert.ok(tool.apt || tool.deb || tool.bin || tool.nupkg, 'each tool is apt packages, a prebuilt package, a released program or a NuGet package');
    // A released program is Linux's, from one of Artifact Keeper's general caches, pinned by its sha256.
    if (tool.bin) {
      assert.ok(!tool.windows);
      assert.match(tool.bin, /^general\/[\w-]+\/[\w./+-]+$/);
      assert.match(tool.sha256, /^[0-9a-f]{64}$/);
      assert.match(tool.env, /^[A-Z_]+$/);
      assert.ok(tool.version);
    }
    if (tool.deb) {
      assert.match(tool.deb, /^debian\/ubuntu\/pool\/[\w./+-]+\.deb$/);
      assert.match(tool.sha256, /^[0-9a-f]{64}$/);
      assert.match(tool.env, /^[A-Z_]+$/);
      assert.ok(tool.version && tool.program);
    }
    // A NuGet package is Windows' (rust/tools.mjs), its files named, from Artifact Keeper's NuGet feed.
    if (tool.nupkg) {
      assert.equal(tool.windows, true);
      assert.match(tool.nupkg, /^nuget\/nuget\/v3\/flatcontainer\/[\w./-]+\.nupkg$/);
      assert.match(tool.sha256, /^[0-9a-f]{64}$/);
      assert.match(tool.env, /^[A-Z_]+$/);
      assert.ok(tool.version && Object.keys(tool.files).length);
    }
  }
  // A C component's Windows tests get ConPTY's pair beside the builds they move between (ORD-854).
  assert.deepEqual(resolve({suites: ['c']}, ['test-tool-conpty']).c.testTools, ['conpty']);
  assert.ok(isSettingTopic('test-tool-conpty'));
});
