import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {lockMembers, packageDirs, releaseChanged, tagsAt, worldSources} from '../rust/world-sources.mjs';
import {rootInputs} from '../rust/world.mjs';
import {worldUnreleased} from '../release.mjs';
import {unchangedName} from '../release/world-release.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const F = 'forgejo.romaine.life';
const base = `https://${F}`;
const lock = ({logline = sha(5), version = '0.1.9', serde = '1.0.0'} = {}) => `version = 4

[[package]]
name = "ordos"
version = "0.1.40"
dependencies = [
 "logline",
 "logline-macros",
 "serde",
]

[[package]]
name = "logline"
version = "${version}"
source = "git+https://${F}/ix/logline#${logline}"

[[package]]
name = "logline-macros"
version = "${version}"
source = "git+https://${F}/ix/logline#${logline}"

[[package]]
name = "serde"
version = "${serde}"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;

test('the world release takes each member of the lock at its commit, with its packages', () => {
  assert.deepEqual(lockMembers(lock(), base), [{repo: 'ix/logline', sha: sha(5), packages: ['logline', 'logline-macros']}]);
  assert.throws(() => lockMembers(lock().replace(`name = "logline-macros"\nversion = "0.1.9"\nsource = "git+https://${F}/ix/logline#${sha(5)}"`, `name = "logline-macros"\nversion = "0.1.9"\nsource = "git+https://${F}/ix/logline#${sha(6)}"`), base), /two commits/);
});

test("a member's release tag is read from Forgejo's tags at its commit, an annotated one by the commit it peels to", () => {
  const listing = [`${sha(1)}\trefs/tags/v0.1.8`, `${sha(2)}\trefs/tags/v0.1.9`, `${sha(5)}\trefs/tags/v0.1.9^{}`, `${sha(5)}\trefs/tags/v1.27.0.2`, `${sha(5)}\trefs/tags/nightly`].join('\n');
  assert.deepEqual(tagsAt(listing, sha(5)).sort(), ['v0.1.9', 'v1.27.0.2']);
  assert.deepEqual(tagsAt('', sha(5)), []);
});

test("the release puts every member in place from its kept clone, tagged, through a patch of every package", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'world-sources-'));
  try {
    const root = path.join(tmp, 'members'), clone = path.join(root, '_group', 'ix', 'logline');
    for (const [dir, name] of [['', null], ['rust', 'logline'], ['macros', 'logline-macros'], ['target/x', 'stray']]) {
      fs.mkdirSync(path.join(clone, dir), {recursive: true});
      fs.writeFileSync(path.join(clone, dir, 'Cargo.toml'), name ? `[package]\nname = "${name}"\nversion = "0.1.9"\n` : '[workspace]\nmembers = ["rust", "macros"]\n');
    }
    assert.deepEqual([...packageDirs(clone).keys()].sort(), ['logline', 'logline-macros']);
    const kept = [], calls = [];
    const keep = async (at, prepare) => prepare(async (repos, options) => { kept.push({at, repos, limit: options.limit}); });
    const run = async args => { calls.push(args.join(' ')); return args[0] === 'ls-remote' ? `${sha(5)}\trefs/tags/v0.1.12` : ''; };
    const {text, members} = await worldSources(lock(), {root, url: repo => `${base}/${repo}.git`, run, keep, base, log: () => {}});
    assert.deepEqual(kept, [{at: root, repos: [{repo: 'ix/logline', sha: sha(5)}], limit: 8}]);
    assert.equal(members.length, 1);
    assert.match(text, /^\[patch\."https:\/\/forgejo\.romaine\.life\/ix\/logline"\]\nlogline = \{ path = ".*ix\/logline\/rust" \}\nlogline-macros = \{ path = ".*ix\/logline\/macros" \}\n/);
    assert.deepEqual(calls, [`ls-remote --tags ${base}/ix/logline.git`, `-C ${clone} tag -f v0.1.12 ${sha(5)}`]);
    // A package the lock names that the clone doesn't hold refuses the build.
    fs.rmSync(path.join(clone, 'macros'), {recursive: true});
    await assert.rejects(worldSources(lock(), {root, url: () => '', run, keep, base, log: () => {}}), /ix\/logline#logline-macros/);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

test("the root's settings and the lock count as changed only beyond the version and the members' commits", () => {
  const manifest = v => `[package]\nname = "ordos"\nversion = "${v}"\n\n[dependencies]\nlogline = { git = "https://${F}/ix/logline" }\n`;
  assert.deepEqual(rootInputs({manifest: manifest('0.1.41'), baseManifest: manifest('0.1.40'), lock: lock({logline: sha(7)}), baseLock: lock()}, base), {manifest: false, lock: false});
  assert.equal(rootInputs({manifest: `${manifest('0.1.41')}tuner = { git = "https://${F}/ix/tuner" }\n`, baseManifest: manifest('0.1.40'), lock: lock(), baseLock: lock()}, base).manifest, true);
  // A member's package version is compiled into it: until anvil stops writing it, it counts.
  assert.equal(rootInputs({manifest: manifest('1'), baseManifest: manifest('1'), lock: lock({version: '0.1.10'}), baseLock: lock()}, base).lock, true);
  assert.equal(rootInputs({manifest: manifest('1'), baseManifest: manifest('1'), lock: lock({serde: '1.0.1'}), baseLock: lock()}, base).lock, true);
  assert.deepEqual(rootInputs({manifest: manifest('1'), baseManifest: null, lock: lock(), baseLock: null}, base), {manifest: true, lock: true});
});

test('the release builds only when the batch changes something it compiles', async () => {
  const world = {root: false, rootInputs: {manifest: false, lock: false}, members: [{repo: 'ix/logline', sha: sha(7), from: sha(5), changed: true}, {repo: 'ix/tuner', sha: sha(1), changed: false, via: ['ix/logline']}]};
  const reads = new Map([['ix/logline', {built: true, lib: new Set(['src/lib.rs']), own: new Set(), whole: new Set()}]]);
  const verdict = (w, files) => releaseChanged(w, {profiles: [], read: () => reads, changesOf: async () => files, log: () => {}});
  assert.deepEqual(await verdict(world, ['README.md', 'docs/a.md']), {changed: false, why: "none of the 1 changed members' files is one this build reads"});
  assert.equal((await verdict(world, ['src/lib.rs'])).changed, true);
  assert.equal((await verdict(world, ['tests/t.rs', 'Cargo.lock'])).changed, false);
  assert.match((await verdict({...world, root: true}, [])).why, /root's own code/);
  assert.match((await verdict({...world, rootInputs: {manifest: true, lock: false}}, [])).why, /Cargo.toml/);
  assert.match((await verdict({...world, rootInputs: {manifest: false, lock: true}}, [])).why, /lock/);
  assert.match((await verdict({...world, rootInputs: undefined}, [])).why, /settings/);
  assert.equal((await verdict({...world, members: [{...world.members[0], from: null}]}, [])).changed, true);
  assert.equal((await verdict(world, null)).changed, true);
  assert.equal((await releaseChanged(null, {})).changed, true);
});

test("a world batch's root commit left untagged releases nothing; a tagged one, or any other commit, releases", () => {
  const message = 'World batch 35: ix/ix#66\n\nThe world\'s list moves.\n\nAnvil-World: ix/ix#35\n';
  assert.equal(worldUnreleased(message, ''), true);
  assert.equal(worldUnreleased(message, 'v0.1.41\n'), false);
  assert.equal(worldUnreleased(message, 'nightly\n'), true);
  assert.equal(worldUnreleased('Fix the README\n', ''), false);
  assert.equal(unchangedName('ix/ix', 'x86_64-pc-windows-msvc'), 'world-unchanged-ix.ix-x86_64-pc-windows-msvc');
});
