// The world's outside crates from one list (rust/crates.mjs, ORD-128; kb world-outside-crates-one-list).
import test from 'node:test';
import assert from 'node:assert/strict';
import {editManifest, inject, line, listText, readList, survey, versionFor} from '../rust/crates.mjs';

const list = readList(`
[crates]
serde = "1.0.229"
toml = "0.9.12+spec-1.1.0"
base64 = { version = "0.22.1", held = { "0.23.1" = ["ix/window", "ix/spotify-player"] } }
windows-sys = { version = "0.61.2", held = { "0.60.2" = ["ix/window"], "0.42.0" = ["ix/window"] } }
"rust-ini" = "0.21.3"

[next]
crates = { base64 = "0.23.1" }
approved-by = "Nelson"
approved = 2026-12-08
request = "ORD-999"
`);
const version = repo => (crate, declared) => versionFor(list, crate, repo, declared);

test('a version line is what a caret requirement on the version accepts', () => {
  assert.deepEqual(['1.4.2', '0.22.1', '0.0.3', '0.9.12+spec-1.1.0'].map(line), ['1', '0.22', '0.0.3', '0.9']);
});

test('the list refuses a version that is not exact, a held line on the crate\'s own line, and a [next] with no approval', () => {
  assert.throws(() => readList('[crates]\nserde = "1"\n'), /isn't an exact version/);
  assert.throws(() => readList('[crates]\nserde = "^1.0.1"\n'), /isn't an exact version/);
  assert.throws(() => readList('[crates]\nbase64 = { version = "0.22.1", held = { "0.22.0" = ["ix/a"] } }\n'), /own line/);
  assert.throws(() => readList('[crates]\nbase64 = { version = "0.22.1", held = { "0.23.0" = ["a"] } }\n'), /owner\/repo/);
  assert.throws(() => readList('[crates]\nbase64 = "0.22.1"\n[next]\ncrates = { base64 = "0.23.0" }\n'), /approved-by.*approved.*request|no approved-by/);
  assert.throws(() => readList('[crates]\nbase64 = "0.22.1"\n[other]\n'), /unknown table/);
});

test("a component takes the crate's version; a held one keeps the line it declares; --next takes the speculative version", () => {
  assert.equal(versionFor(list, 'base64', 'ix/tuimail', '0.22'), '0.22.1');
  assert.equal(versionFor(list, 'base64', 'ix/tuimail', '0.23'), '0.22.1', 'not held: moved to the world\'s line');
  assert.equal(versionFor(list, 'base64', 'ix/window', '0.23.1'), '0.23.1');
  assert.equal(versionFor(list, 'base64', 'IX/Window', '0.22'), '0.22.1', 'a held component declaring the main line takes it');
  assert.equal(versionFor(list, 'windows-sys', 'ix/window', '0.42.0'), '0.42.0');
  assert.equal(versionFor(list, 'windows-sys', 'ix/window', '0.60'), '0.60.2');
  assert.equal(versionFor(list, 'base64', 'ix/tuimail', '0.22', {next: true}), '0.23.1');
  assert.equal(versionFor(list, 'anyhow', 'ix/tuimail', '1'), null);
});

test('every form of a crates.io requirement is set, comments and layout kept; git, path and workspace entries are left alone', () => {
  const before = `[package]
name = "kb"
version = "0.1.29"

[dependencies]
# a neighbour, by repository alone
netclient = { git = "https://forgejo.romaine.life/ix/netclient" }
local = { path = "../local" }
serde = { version = "1.0", features = ["derive"] } # derive for gojson
base64 = "0.22"
ini = { package = "rust-ini", version = "0.21" }
toml = { version = "0.9", default-features = false }
shared.workspace = true

[target.'cfg(windows)'.dependencies]
windows-sys = { version = "0.61", features = ["Win32_Foundation"] }

[dev-dependencies.serde]
version = "1"
features = ["derive"]

[workspace.dependencies]
base64 = "0.22.0"
`;
  const {text, changed, refused} = editManifest(before, version('ix/kb'));
  assert.deepEqual(refused, []);
  assert.deepEqual(changed.map(c => `${c.crate} ${c.from} -> ${c.to}`), [
    'serde 1.0 -> 1.0.229', 'base64 0.22 -> 0.22.1', 'rust-ini 0.21 -> 0.21.3', 'toml 0.9 -> 0.9.12',
    'windows-sys 0.61 -> 0.61.2', 'serde 1 -> 1.0.229', 'base64 0.22.0 -> 0.22.1']);
  assert.equal(text, before
    .replace('version = "1.0", features', 'version = "1.0.229", features')
    .replace('base64 = "0.22"\n', 'base64 = "0.22.1"\n')
    .replace('version = "0.21" }', 'version = "0.21.3" }')
    .replace('version = "0.9", default', 'version = "0.9.12", default')
    .replace('version = "0.61", features', 'version = "0.61.2", features')
    .replace('version = "1"\nfeatures', 'version = "1.0.229"\nfeatures')
    .replace('base64 = "0.22.0"', 'base64 = "0.22.1"'));
  assert.deepEqual(editManifest(text, version('ix/kb')).changed, [], 'injecting again changes nothing');
});

test('a crate the list does not hold is refused, by its package name past a rename', () => {
  const {refused} = editManifest('[dependencies]\nanyhow = "1"\nmy-ini = { package = "rust-ini-fork", version = "1" }\nserde = "1"\n', version('ix/kb'));
  assert.deepEqual(refused.map(r => r.crate), ['anyhow', 'rust-ini-fork']);
  const result = inject([{path: 'Cargo.toml', text: '[dependencies]\nanyhow = "1"\n'}], {repo: 'ix/kb', list});
  assert.deepEqual(result.refused, [{path: 'Cargo.toml', crate: 'anyhow', declared: '1'}]);
});

test('a requirement moved off its line is marked, and a held component keeps its line', () => {
  const kb = editManifest('[dependencies]\nbase64 = "0.23"\n', version('ix/kb'));
  assert.deepEqual(kb.changed, [{crate: 'base64', from: '0.23', to: '0.22.1', moved: true}]);
  const window = editManifest('[dependencies]\nbase64 = "0.23"\n[target.\'cfg(windows)\'.dependencies]\nwindows-sys = "0.42"\n', version('ix/window'));
  assert.deepEqual(window.changed.map(c => [c.to, c.moved]), [['0.23.1', false], ['0.42.0', false]]);
});

test('a dependency table with no version gets one, and a dotted name.version is set', () => {
  const sub = editManifest('[dependencies.serde]\nfeatures = ["derive"]\n', version('ix/kb'));
  assert.equal(sub.text, '[dependencies.serde]\nversion = "1.0.229"\nfeatures = ["derive"]\n');
  const dotted = editManifest('[dependencies]\nserde.version = "1"\nserde.features = ["derive"]\n', version('ix/kb'));
  assert.equal(dotted.text, '[dependencies]\nserde.version = "1.0.229"\nserde.features = ["derive"]\n');
});

test('the first list takes each crate at the lock\'s version on the line most components declare, the others held', async () => {
  const lock = `version = 4
[[package]]
name = "base64"
version = "0.22.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
[[package]]
name = "base64"
version = "0.23.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;
  const manifest = req => [{path: 'Cargo.toml', text: `[dependencies]\nbase64 = "${req}"\ncriterion = "0.8"\n`}];
  const index = async () => [{vers: '0.8.1'}, {vers: '0.8.2'}, {vers: '0.9.0-rc.1'}, {vers: '0.8.3', yanked: true}];
  const {crates, unresolved} = await survey(lock, [
    {repo: 'ix/a', files: manifest('0.22')}, {repo: 'ix/b', files: manifest('0.22.0')}, {repo: 'IX/Window', files: manifest('0.23')}], {index});
  assert.deepEqual(unresolved, []);
  assert.deepEqual(crates, {base64: {version: '0.22.1', held: {'0.23.1': ['ix/window']}}, criterion: '0.8.2'});
  assert.deepEqual(readList(listText(crates)).crates.get('base64').held.get('0.23.1'), ['ix/window']);
});

test('a manifest the reader cannot read back (an inline table over lines, TOML 1.1) is refused, nothing written', () => {
  assert.throws(() => editManifest('[dependencies]\ntoml = {\n  version = "0.9",\n}\n', version('ix/kb')), /nothing written/);
});

test("the batch's check refuses a held line that grew, a dropped crate still taken, and a lock off the list; it says what moved", async () => {
  const {checkList} = await import('../rust/crates.mjs');
  const crates = 'registry+https://github.com/rust-lang/crates.io-index';
  const lock = `version = 4
[[package]]
name = "kb"
version = "0.1.0"
source = "git+https://forgejo.example/ix/kb#abc"
dependencies = ["base64 0.22.1", "serde"]
[[package]]
name = "base64"
version = "0.22.1"
source = "${crates}"
[[package]]
name = "base64"
version = "0.23.1"
source = "${crates}"
[[package]]
name = "serde"
version = "1.0.229"
source = "${crates}"
`;
  const base = '[crates]\nserde = "1.0.229"\nbase64 = { version = "0.22.1", held = { "0.23.1" = ["ix/window"] } }\n';
  assert.deepEqual(checkList(base, lock, base, 'https://forgejo.example'), {problems: [], said: []});
  const grown = base.replace('["ix/window"]', '["ix/window", "ix/kb"]');
  assert.match(checkList(grown, lock, base, 'https://forgejo.example').problems.join(), /ix\/kb added to held line 0\.23/);
  const newLine = base.replace('"0.23.1" = ["ix/window"]', '"0.23.1" = ["ix/window"], "0.21.0" = ["ix/old"]');
  assert.match(checkList(newLine, lock, base, 'https://forgejo.example').problems.join(), /held line 0\.21 is new/);
  const dropped = base.replace('serde = "1.0.229"\n', '');
  assert.match(checkList(dropped, lock, base, 'https://forgejo.example').problems.join(), /serde is dropped from the list but kb still take/);
  const moved = base.replace('serde = "1.0.229"', 'serde = "1.0.230"');
  const result = checkList(moved, lock, base, 'https://forgejo.example');
  assert.deepEqual(result.problems, ['serde: the lock holds 1.0.229, the list 1.0.230 on that line']);
  assert.deepEqual(result.said, ['moved: serde 1.0.229 -> 1.0.230; taken by kb']);
  assert.match(checkList('[crates]\nserde = "1"\n', lock).problems.join(), /isn't an exact version/);
  // A line move with kb left on the old line: kb still takes it.
  const lineMove = base.replace('base64 = { version = "0.22.1", held = { "0.23.1" = ["ix/window"] } }', 'base64 = "0.23.1"');
  assert.deepEqual(checkList(lineMove, lock, base, 'https://forgejo.example').problems,
    ["base64: kb still take 0.22.1, a line the list doesn't carry; a line move lands with every component on the old line"]);
});

test('a list move is read as each version that took another\'s place, on its line or as the line moves', async () => {
  const {listMoves} = await import('../rust/crates.mjs');
  const base = readList('[crates]\nserde = "1.0.229"\nanyhow = "1.0.104"\nbase64 = { version = "0.22.1", held = { "0.23.1" = ["ix/window"] } }\n');
  const list = readList('[crates]\nserde = "1.0.230"\nanyhow = "1.0.104"\nbase64 = "0.23.1"\nfresh = "1.0.0"\n');
  assert.deepEqual(listMoves(base, list), [{crate: 'serde', from: '1.0.229', to: '1.0.230'}]);
  const lineMove = readList('[crates]\nserde = "1.0.229"\nanyhow = "1.0.104"\nbase64 = "0.24.0"\n');
  assert.deepEqual(listMoves(base, lineMove), [{crate: 'base64', from: '0.22.1', to: '0.24.0'}]);
});

test('the lock moves in its text: the old entry takes the new version and checksum, or goes where the new one is there; references follow', async () => {
  const {moveLock} = await import('../rust/crates.mjs');
  const crates = 'registry+https://github.com/rust-lang/crates.io-index';
  const lock = `version = 4

[[package]]
name = "base64"
version = "0.22.1"
source = "${crates}"
checksum = "aaa"

[[package]]
name = "base64"
version = "0.23.1"
source = "${crates}"
checksum = "bbb"

[[package]]
name = "kb"
version = "0.1.0"
source = "git+https://forgejo.example/ix/kb#abc"
dependencies = [
 "base64 0.22.1",
 "serde",
]

[[package]]
name = "serde"
version = "1.0.229"
source = "${crates}"
checksum = "ccc"
`;
  const {text, made} = moveLock(lock, [{crate: 'serde', from: '1.0.229', to: '1.0.230'}, {crate: 'base64', from: '0.22.1', to: '0.23.1'}], (crate, version) => `${crate}-${version}-sum`);
  assert.equal(made.length, 2);
  assert.equal(text, lock
    .replace(`[[package]]\nname = "base64"\nversion = "0.22.1"\nsource = "${crates}"\nchecksum = "aaa"\n\n`, '')
    .replace(' "base64 0.22.1",', ' "base64 0.23.1",')
    .replace('version = "1.0.229"\nsource = "' + crates + '"\nchecksum = "ccc"', 'version = "1.0.230"\nsource = "' + crates + '"\nchecksum = "serde-1.0.230-sum"'));
  assert.throws(() => moveLock(lock, [{crate: 'serde', from: '1.0.229', to: '9.9.9'}], () => undefined), /isn't in the crates index/);
});
