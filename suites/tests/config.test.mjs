import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {config, fleet, validate} from '../config.mjs';
import {currentTopics, resolve, settingTopics, validTopic} from '../topics.mjs';
import {checkVariants} from '../fingerprints.mjs';
import {serviceImages} from '../conventions.mjs';
import {rustTargets} from '../layout.mjs';
import {checksFor, emptyRule, missingPins, topicsFor} from '../fleet.mjs';

test('unknown settings and unsafe paths fail visibly', () => {
  for (const bad of [{}, {suites: ['nope']}, {suites: ['default']}, {suites: ['go', 'go']}, {suites: [], go: {command: 'whatever'}},
    {suites: [], inputs: {'go.test': ['assets/**']}}, {suites: [], go: {platforms: ['windows-latest']}}, {suites: [], release: {app: true}},
    {suites: ['release'], release: {prefix: 'v0.1'}}, {suites: ['tofu'], tofu: {version: '1.9.0'}}, {suites: ['docs'], docs: {required: ['INDEX.md']}}, {suites: ['web-app'], web: {node: '22'}},
    {suites: ['cluster-service'], cluster: {image: 'forgejo.romaine.life/o/app'}}, {suites: ['web-app'], web: {pinFile: 'k8s/values.yaml'}},
    {suites: ['web-app'], topics: ['web-static', 'web-image']}, {suites: ['python'], nas: false}, {suites: ['python'], nas: 'yes'},
    {suites: ['go'], applier: true}, {suites: ['go'], applier: 'avatars'}, {suites: ['go'], applier: 'Avatars/Home'},
    {suites: ['python'], applier: 'homesvc/nas'}, {suites: ['python'], nas: true, applier: 'avatars/home'}]) {
    assert.throws(() => validate(bad), JSON.stringify(bad));
  }
  assert.deepEqual(validate({suites: ['go'], topics: ['go-test-windows', 'go-test-linux']}).suites, ['go']);
  // A release reaches the PCs through at-update (app); home-sync installs no release, so its
  // old topic is no setting (AHT-231).
  assert.deepEqual(validate({suites: ['go', 'release'], topics: ['release-go', 'app']}, 'romaine-life/probe').topics, ['release-go', 'app']);
  assert.throws(() => validate({suites: ['go', 'release'], topics: ['release-go', 'home-sync']}, 'romaine-life/probe'), /topics must name each setting topic once/);
  // nas: homesvc on the NAS applies the repo's merged default branch (AHT-177).
  assert.equal(validate({suites: ['python'], nas: true}).nas, true);
  // applier: another service applies the repo and reports so as that source (AVATARS-6).
  assert.equal(validate({suites: ['go', 'release'], topics: ['release-module'], applier: 'avatars/home'}).applier, 'avatars/home');
});

test('setting topics are Forgejo topics, never a suite, and the list holds only them', () => {
  for (const topic of settingTopics) assert.ok(validTopic(topic) && !topic.startsWith('ci-'), topic);
  for (const topics of [['ci-go'], ['game'], ['go-race', 'go-race'], 'go-race']) assert.throws(() => validate({suites: ['go'], topics}), JSON.stringify(topics));
  assert.throws(() => validate({suites: ['go'], topics: settingTopics.slice(0, 25)}), /25 topics/);
});

test('a selected value is in the list exactly when its topic is', () => {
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

test('a repository reads its own entry from the fleet list with its live topics, and one it leaves out has no suites', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-'));
  const file = path.join(dir, 'fleet.json');
  const saved = process.env.CI_TOPICS;
  try {
    fs.writeFileSync(file, JSON.stringify({repos: {'o/one': {suites: ['go'], topics: ['go-test-windows']}}}));
    const repos = fleet(file);
    // The topics the repository carries when it runs decide, not the list's.
    assert.deepEqual(config('o/one', repos, ['go-test-windows']).go.platforms, ['windows-latest']);
    assert.equal(config('o/one', repos, []).go, undefined);
    delete process.env.CI_TOPICS;
    assert.throws(() => config('o/one', repos), /topics weren't read/);
    process.env.CI_TOPICS = '["go-test-windows","go-test-linux"]';
    assert.deepEqual(config('o/one', repos).go.platforms, ['ubuntu-latest', 'windows-latest']);
    assert.deepEqual(config('o/other', repos), {suites: []});
    assert.throws(() => currentTopics('{"go-race":true}'), /JSON list/);
    fs.writeFileSync(file, JSON.stringify({repos: {'not a name': {suites: []}}}));
    assert.throws(() => fleet(file), /owner\/repo/);
  } finally {
    if (saved === undefined) delete process.env.CI_TOPICS; else process.env.CI_TOPICS = saved;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Fleet owns ci- and setting topics, and leaves any other topic as it is', () => {
  assert.deepEqual(topicsFor(['game', 'ci-old', 'go-race', 'rust-audit'], ['go'], ['go-race', 'windows-powershell']), ['ci-go', 'game', 'go-race', 'windows-powershell']);
  assert.deepEqual(topicsFor(['game', 'ci-go', 'go-race'], []), ['game']);
  // app is a setting topic: Fleet puts it on, and takes it off a repository whose entry drops it.
  assert.deepEqual(topicsFor(['game', 'ci-go'], ['go', 'release'], ['app', 'release-go']), ['app', 'ci-go', 'ci-release', 'game', 'release-go']);
  assert.deepEqual(topicsFor(['app', 'ci-go'], ['go'], ['go-race']), ['ci-go', 'go-race']);
});

test('Fleet takes only its own rule off an empty repository, so its first push can land', () => {
  const checks = checksFor(['go', 'release']);
  assert.equal(emptyRule({enable_push: false, enable_status_check: true, status_check_contexts: [...checks].reverse()}, checks), true);
  assert.equal(emptyRule({enable_push: true, enable_status_check: true, status_check_contexts: checks}, checks), false, 'pushes allowed: set by hand');
  assert.equal(emptyRule({enable_push: false, enable_status_check: true, status_check_contexts: [...checks, 'other']}, checks), false, 'another check: set by hand');
  assert.equal(emptyRule({enable_push: false, enable_status_check: false}, checks), false);
});

test('the real fleet list is valid', () => {
  assert.ok(Object.keys(fleet()).length > 0);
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

test("Fleet takes a latest download's first pin when its lock doesn't exist yet", () => {
  const list = JSON.stringify([
    {latest: 'https://artifacts.home.romaine.life/general/x/a-latest.7z', lock: 'release/a.lock', extract: '*/a.exe', destination: 'dist/a.exe'},
    {latest: 'https://artifacts.home.romaine.life/general/x/a-latest.7z', lock: 'release/a.lock', extract: '*/b.dat', destination: 'dist/b.dat'},
    {url: 'https://artifacts.home.romaine.life/general/y.zip', sha256: '0'.repeat(64), destination: 'dist/y.zip'}]);
  assert.deepEqual(missingPins(list, () => false), ['release/a.lock'], 'one lock, named once; a pinned download has none');
  assert.deepEqual(missingPins(list, lock => lock === 'release/a.lock'), [], 'a pin that exists is left to the hand-run take-up');
  assert.deepEqual(missingPins('', () => false), [], 'no release/dependencies.json');
  assert.deepEqual(missingPins('{', () => false), [], 'an unreadable list is the release check\'s to fail');
});
