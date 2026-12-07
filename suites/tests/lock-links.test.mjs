// The world's lock links (rust/lock-links.mjs, PIPT-130): a package and its dependency linked to two
// versions of a crate that one version would serve are refused before anything compiles.
import test from 'node:test';
import assert from 'node:assert/strict';
import {accepts, cargoRange, checkLinks, indexPath, manifestRequirements, requireLinks, splits} from '../rust/lock-links.mjs';
import {lockPackages} from '../rust/world.mjs';

const host = 'https://forgejo.example';
const crates = 'registry+https://github.com/rust-lang/crates.io-index';
const lock = packages => `version = 4\n\n${packages.map(([name, version, deps = [], source = crates]) =>
  `[[package]]\nname = "${name}"\nversion = "${version}"\n${source ? `source = "${source}"\n` : ''}dependencies = [${deps.map(dep => JSON.stringify(dep)).join(', ')}]\n`).join('\n')}`;
// A sparse index of {name: {version: [[crate, req], ...]}}.
const index = map => async name => Object.entries(map[name] || {}).map(([vers, deps]) => ({vers, deps: deps.map(([dep, req, extra = {}]) => ({name: dep, req, kind: 'normal', ...extra}))}));

// Batch 16's lock: gpu-allocator 0.28.0 (windows >=0.53, <=0.62) linked to windows 0.54.0, which cpal
// had, beside wgpu-hal 30.0.2 on windows 0.62.2, which hands it DirectX objects.
const batch16 = (allocatorWindows) => lock([
  ['wgpu-hal', '30.0.2', ['gpu-allocator', 'windows 0.62.2']],
  ['gpu-allocator', '0.28.0', [`windows ${allocatorWindows}`]],
  ['cpal', '0.16.0', ['windows 0.54.0']],
  ['windows', '0.54.0'],
  ['windows', '0.62.2'],
]);
const wgpu = index({'wgpu-hal': {'30.0.2': [['windows', '0.62'], ['gpu-allocator', '0.28']]}, 'gpu-allocator': {'0.28.0': [['windows', '>=0.53, <=0.62']]}, cpal: {'0.16.0': [['windows', '0.54']]}});

test('batch 16: gpu-allocator held on windows 0.54 beside wgpu-hal on 0.62 is refused, naming both sides and the fix', async () => {
  const said = [];
  await assert.rejects(requireLinks(batch16('0.54.0'), {index: wgpu, manifests: async () => [], host, log: line => said.push(line)}), /E0277/);
  const error = said.find(line => line.startsWith('::error'));
  assert.match(error, /windows: wgpu-hal 30\.0\.2 uses 0\.62\.2, its dependency gpu-allocator 0\.28\.0 uses 0\.54\.0; gpu-allocator 0\.28\.0 accepts windows 0\.62\.2 \(>=0\.53, <=0\.62\): link it to 0\.62\.2/);
});

test('the fixed lock (ix/ix 16d6ba51, gpu-allocator on windows 0.62.2) passes, with cpal still on 0.54', async () => {
  const result = await requireLinks(batch16('0.62.2'), {index: wgpu, manifests: async () => [], host, log: () => {}});
  assert.deepEqual([result.splits, result.lowered.length], [0, 0]);
});

test("a lowered link main's lock already holds passes: the batch is judged on what it changes (world batch 1)", async () => {
  const said = [];
  const result = await requireLinks(batch16('0.54.0'), {index: wgpu, manifests: async () => [], host, baseLock: batch16('0.54.0'), log: line => said.push(line)});
  assert.deepEqual([result.splits, result.held, result.lowered.length], [1, 1, 0]);
  assert.match(said[0], /1 already in main's lock and not judged/);
  assert.ok(!said.some(line => line.startsWith('::error')));
});

test("a lowered link the batch makes is refused, though main's lock has splits of its own", async () => {
  const main = lock([['a', '1.0.0', ['b', 'windows-sys 0.61.2']], ['b', '1.0.0', ['windows-sys 0.52.0']], ['windows-sys', '0.52.0'], ['windows-sys', '0.61.2']]);
  const batch = lock([['a', '1.0.0', ['b', 'windows-sys 0.61.2']], ['b', '1.0.0', ['windows-sys 0.52.0']], ['windows-sys', '0.52.0'], ['windows-sys', '0.61.2'],
    ['wgpu-hal', '30.0.2', ['gpu-allocator', 'windows 0.62.2']], ['gpu-allocator', '0.28.0', ['windows 0.54.0']], ['windows', '0.54.0'], ['windows', '0.62.2']]);
  const reqs = index({'wgpu-hal': {'30.0.2': [['windows', '0.62'], ['gpu-allocator', '0.28']]}, 'gpu-allocator': {'0.28.0': [['windows', '>=0.53, <=0.62']]},
    a: {'1.0.0': [['windows-sys', '0.61'], ['b', '1']]}, b: {'1.0.0': [['windows-sys', '>=0.52, <0.62']]}});
  const result = await checkLinks(batch, {index: reqs, manifests: async () => [], host, baseLock: main});
  assert.deepEqual([result.splits, result.held], [2, 1]);
  assert.deepEqual(result.lowered.map(split => `${split.dependency.name} ${split.crate}`), ['gpu-allocator windows']);
});

// World batch 17 (ix/ix run 361, ORD-104): main held tuimail 0.2.13 on windows-sys 0.61.2 beside its
// dependency arboard 3.7.0 on 0.52.0, which accepts 0.61.2. The batch bumped tuimail and moved no link.
const tuimailLock = (tuimail, arboard = '3.7.0', extra = []) => lock([
  ['tuimail', tuimail, [`arboard ${arboard}`, 'windows-sys 0.61.2'], 'git+https://forgejo.example/ix/tuimail#abc'],
  ['arboard', arboard, ['windows-sys 0.52.0']], ['windows-sys', '0.52.0'], ['windows-sys', '0.61.2'], ...extra]);
const tuimailReqs = index({arboard: {'3.7.0': [['windows-sys', '>=0.52.0, <0.62.0']], '3.8.0': [['windows-sys', '>=0.52.0, <0.62.0']]}});
const tuimailManifest = async () => [{path: 'Cargo.toml', text: '[package]\nname = "tuimail"\n[dependencies]\nwindows-sys = "0.61"\narboard = "3"\n'}];

test("a split main holds is the same split once the batch bumps its package's version (world batch 17)", async () => {
  const result = await checkLinks(tuimailLock('0.2.16'), {index: tuimailReqs, manifests: tuimailManifest, host, baseLock: tuimailLock('0.2.13')});
  assert.deepEqual([result.splits, result.held, result.lowered.length], [1, 1, 0]);
});

test('a bumped package beside a dependency newly linked low is still refused', async () => {
  // The batch brings arboard 3.8.0 in on windows-sys 0.52.0: a new entry, linked afresh, lowered.
  const result = await checkLinks(tuimailLock('0.2.16', '3.8.0', [['arboard', '3.7.0', ['windows-sys 0.52.0']]]),
    {index: tuimailReqs, manifests: tuimailManifest, host, baseLock: tuimailLock('0.2.13')});
  assert.deepEqual(result.lowered.map(split => `${split.package.name} ${split.package.version} -> ${split.dependency.name} ${split.dependency.version}`), ['tuimail 0.2.16 -> arboard 3.8.0']);
});

test('a split a fresh resolution gives passes: each side on the highest version its requirement allows', async () => {
  // rustix capped at windows-sys 0.59, errno on 0.61 though it accepts 0.59 too.
  const text = lock([['rustix', '0.38.44', ['errno', 'windows-sys 0.59.0']], ['errno', '0.3.15', ['windows-sys 0.61.2']], ['windows-sys', '0.59.0'], ['windows-sys', '0.61.2']]);
  const result = await checkLinks(text, {index: index({rustix: {'0.38.44': [['windows-sys', '>=0.52, <=0.59'], ['errno', '0.3']]}, errno: {'0.3.15': [['windows-sys', '>=0.52, <0.62']]}}), manifests: async () => [], host});
  assert.equal(result.splits, 1);
  assert.deepEqual(result.lowered, []);
  // Two majors that can't meet (thiserror 1 and 2) aren't the lock's doing either.
  const majors = lock([['a', '1.0.0', ['b', 'thiserror 2.0.1']], ['b', '1.0.0', ['thiserror 1.0.69']], ['thiserror', '1.0.69'], ['thiserror', '2.0.1']]);
  assert.deepEqual((await checkLinks(majors, {index: index({a: {'1.0.0': [['thiserror', '2']]}, b: {'1.0.0': [['thiserror', '1']]}}), manifests: async () => [], host})).lowered, []);
});

test('a dependency taking both versions of a crate (serde_with on jiff 0.2 and 1) is no split', () => {
  const text = lock([['atuin-client', '18.26.0', ['serde_with', 'jiff 1.1.0']], ['serde_with', '3.25.0', ['jiff 0.2.46', 'jiff 1.1.0']], ['jiff', '0.2.46'], ['jiff', '1.1.0']]);
  assert.deepEqual(splits(lockPackages(text, host)), []);
});

test("a git package's requirement is read from its Cargo.toml at its commit, through workspace inheritance and renames", async () => {
  const files = [
    {path: 'Cargo.toml', text: '[workspace]\nmembers = ["crates/hal"]\n[workspace.dependencies]\nwin = {package = "windows", version = ">=0.53, <=0.62"}\n'},
    {path: 'crates/hal/Cargo.toml', text: '[package]\nname = "our-allocator"\nversion = "0.1.0"\n[target.\'cfg(windows)\'.dependencies]\nwin = {workspace = true, features = ["x"]}\n'},
  ];
  assert.deepEqual(manifestRequirements(files, {name: 'our-allocator'}, 'windows'), ['>=0.53, <=0.62']);
  assert.equal(manifestRequirements(files, {name: 'absent'}, 'windows'), null);
  const git = `git+${host}/ix/our-allocator?branch=main#abc123`;
  const text = lock([['wgpu-hal', '30.0.2', ['our-allocator', 'windows 0.62.2']], ['our-allocator', '0.1.0', ['windows 0.54.0'], git], ['windows', '0.54.0'], ['windows', '0.62.2']]);
  const asked = [];
  const result = await checkLinks(text, {index: wgpu, manifests: async (repo, commit) => { asked.push(`${repo}#${commit}`); return files; }, host});
  assert.equal(result.lowered.length, 1);
  assert.ok(asked.every(entry => entry === 'ix/our-allocator#abc123'));
});

test("the root's own package (no source) is read from the checkout's Cargo.toml", async () => {
  // The root on windows 0.54 though it accepts 0.62, beside a dependency on 0.62.
  const text = lock([['ordos', '0.1.15', ['lsd', 'windows 0.54.0'], null], ['lsd', '1.2.0', ['windows 0.62.2']], ['windows', '0.54.0'], ['windows', '0.62.2']]);
  const result = await checkLinks(text, {index: index({lsd: {'1.2.0': [['windows', '0.62']]}}), manifests: async () => [], local: [{path: 'Cargo.toml', text: '[package]\nname = "ordos"\nversion = "0.1.15"\n[dependencies]\nwindows = ">=0.54, <0.63"\n'}], host});
  assert.equal(result.lowered.length, 1);
  assert.deepEqual(result.lowered[0].packageAccepts, ['>=0.54, <0.63']);
});

test('a split whose requirements can\'t be read is warned of, not refused', async () => {
  const said = [];
  const result = await requireLinks(batch16('0.54.0'), {index: index({}), manifests: async () => [], host, log: line => said.push(line)});
  assert.equal(result.unread.length, 1);
  assert.ok(said.some(line => line.startsWith('::warning title=World lock link unread::wgpu-hal') && line.includes('no manifest names it')));
  // crates.io unreachable: warned of with its error, the batch goes on.
  const down = await requireLinks(batch16('0.54.0'), {index: async () => { throw new Error('GET index.crates.io: HTTP 503'); }, manifests: async () => [], host, log: line => said.push(line)});
  assert.equal(down.lowered.length, 0);
  assert.ok(said.some(line => line.includes('HTTP 503')));
});

test("Cargo requirements and the sparse index's layout", () => {
  assert.equal(cargoRange('0.58'), '^0.58');
  assert.equal(cargoRange('>= 0.52, < 0.62'), '>=0.52 <0.62');
  assert.ok(accepts('>=0.53, <=0.62', '0.62.2'));
  assert.ok(!accepts('0.58', '0.62.2'));
  assert.ok(accepts('0.9', '0.9.12+spec-1.1.0'));
  assert.ok(accepts('=1.2', '1.2.7') && !accepts('~1.2.3', '1.3.0') && accepts('*', '4.0.0'));
  assert.deepEqual(['a', 'ab', 'abc', 'gpu-allocator', 'Windows'].map(indexPath), ['1/a', '2/ab', '3/a/abc', 'gp/u-/gpu-allocator', 'wi/nd/windows']);
});
