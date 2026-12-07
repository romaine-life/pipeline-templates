import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {copyBaseline, fingerprintHex, judgeUnit, unfinishedUnit, unfinishedUnits, unitFingerprints, unitFolders} from '../rust/cold.mjs';
import {coldGuard} from '../rust/units.mjs';

// PIPT-134: CI judges each third-party unit cargo compiled against what the claimed copy held.
const home = String.raw`C:\Users\upstairspc\.cargo`;
const flags = '["--cfg","windows_slim_errors","-C","target-feature=+crt-static"]';
// A unit as cargo leaves it: dep-info naming its sources under a CARGO_HOME, a library, and its
// fingerprint records (fingerprint/lib-<crate>.json, its u64s as cargo writes them, and the hash file).
function unit(dir, {pkg = 'serde_core', version = '1.0.229', hash, from = home, features = '["alloc", "std"]', profile = '11926785003450549200', rustflags = flags,
  config = '2766441682271924983', path: source = '16023555195159687671', deps = [], envs = [], print = hash}) {
  const folder = path.join(dir, 'debug', 'build', pkg, hash), out = path.join(folder, 'out'), records = path.join(folder, 'fingerprint'), target = pkg.replace(/-/g, '_');
  fs.mkdirSync(out, {recursive: true});
  fs.mkdirSync(records, {recursive: true});
  fs.writeFileSync(path.join(out, `${target}-${hash}.d`), `x.d: ${from}\\registry\\src\\index.crates.io-1\\${pkg}-${version}\\src\\lib.rs\n\n${envs.map(env => `# env-dep:${env}\n`).join('')}`);
  fs.writeFileSync(path.join(out, `lib${target}-${hash}.rlib`), '');
  const json = `{"rustc":11991369547787020153,"features":${JSON.stringify(features)},"declared_features":"[]","target":6810695588070812737,"profile":${profile},"path":${source},"deps":[${deps.map(([name, n]) => `[1,"${name}",false,${n}]`).join(',')}],"local":[],"rustflags":${rustflags},"config":${config},"compile_kind":0}`;
  fs.writeFileSync(path.join(records, `lib-${target}.json`), json);
  fs.writeFileSync(path.join(records, `lib-${target}`), print);
  return `debug/build/${pkg}/${hash}`;
}
const copy = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ci-cold-'));
const baselineOf = dir => ({...copyBaseline({dir, units: unitFolders(dir)}), unfinished: new Set()});

test("a fingerprint's u64s keep every digit, and a dependency's is named as cargo names its hash file", () => {
  // Read from upstairspc's ix/ix copy: serde_core's lib depends on its build script's run, whose
  // hash file holds e95f0b6aa042ced7.
  assert.equal(fingerprintHex('15550439820098232297'), 'e95f0b6aa042ced7');
  const dir = copy();
  try {
    const at = unit(dir, {hash: '6c3629af38fc8803', deps: [['build_script_build', '15550439820098232297']]});
    const [print] = unitFingerprints(path.join(dir, ...at.split('/')));
    assert.equal(print.profile, '11926785003450549200', 'not rounded as JSON.parse rounds it');
    assert.equal(print.deps, 'e95f0b6aa042ced7');
    assert.equal(print.hash, '6c3629af38fc8803');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test("the build's own changes pass: a version, features, dependencies, a profile or flags the copy never built", () => {
  const dir = copy();
  try {
    unit(dir, {hash: '2b08d5cd9eb2497f'});
    const base = baselineOf(dir);
    const judged = more => judgeUnit(unit(dir, {hash: 'aaaaaaaaaaaaaaaa', ...more}), base);
    assert.equal(judged({version: '1.0.230'}), null, 'a version it never built');
    assert.equal(judged({features: '["alloc", "default", "rc", "std"]'}), null, 'batch 25: features the copy never built it with');
    assert.equal(judged({deps: [['build_script_build', '1']]}), null, 'a dependency built anew');
    assert.equal(judged({profile: '11528375766455597691'}), null, 'another profile: a host unit now also taken at run time');
    assert.equal(judged({rustflags: '["--cfg","tokio_unstable"]'}), null, 'flags no unit in the copy has: a change to the Cargo config');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('a cold build is named: another CARGO_HOME, other flags the copy knows, another source path, or a unit compiled again for nothing', () => {
  const dir = copy();
  try {
    unit(dir, {hash: '2b08d5cd9eb2497f'});
    unit(dir, {pkg: 'itoa', version: '1.0.15', hash: '1111111111111111', rustflags: '["--cfg","other"]'});
    const held = unit(dir, {pkg: 'ryu', version: '1.0.20', hash: '2222222222222222'});
    const enved = unit(dir, {pkg: 'prompt-links', version: '0.1.0', hash: '3333333333333333', envs: ['VERSION=v0.1.22']});
    const base = baselineOf(dir);
    const judged = more => judgeUnit(unit(dir, {hash: 'aaaaaaaaaaaaaaaa', ...more}), base);
    assert.match(judged({from: String.raw`D:\agents\ci\cache\cargo-home\plans`}).why, /CARGO_HOME C:\\Users\\upstairspc\\\.cargo and this build uses D:\\agents/);
    assert.match(judged({rustflags: '["--cfg","other"]'}).why, /other rustflags or Cargo config/);
    assert.match(judged({path: '1'}).why, /source at another path/);
    // ryu compiled again in its own folder, nothing under it built anew.
    unit(dir, {pkg: 'ryu', version: '1.0.20', hash: '2222222222222222', print: 'ffffffffffffffff'});
    assert.match(judgeUnit(held, base).why, /held this very unit \(debug\/build\/ryu\/2222222222222222\)/);
    // In its own folder, but a killed build left it half-written, or a variable it reads changed.
    assert.equal(judgeUnit(held, {...base, unfinished: new Set([held])}), null);
    assert.equal(judgeUnit(enved, base), null);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test("a unit rebuilt since the claim counts as held, but not as it was; a killed build's half-written unit is found", async () => {
  const dir = copy();
  try {
    const at = unit(dir, {hash: '2b08d5cd9eb2497f'});
    const started = Date.now() - 60_000;
    const base = copyBaseline({dir, units: unitFolders(dir), started});
    assert.deepEqual(base.units.get(at), {rewritten: true});
    assert.equal(base.crates.size, 0);
    fs.writeFileSync(path.join(dir, ...at.split('/'), 'fingerprint', 'lib-serde_core'), '');
    assert.deepEqual([...await unfinishedUnits(dir, unitFolders(dir))], [at]);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

// PIPT-140: cargo makes every planned unit's folders, empty, before compiling anything, so a build
// killed early (run 465, the ci node out of memory) leaves units it never started. Compiling one
// later (run 472: xshell-macros) is the unit's first build, not a cold one.
test("a unit a killed build planned but never started is found at the claim, and compiling it isn't cold", async () => {
  const dir = copy();
  try {
    const finished = unit(dir, {hash: '2b08d5cd9eb2497f'});
    const planned = 'debug/build/xshell-macros/b7867340c3de0a2c', folder = path.join(dir, ...planned.split('/'));
    fs.mkdirSync(path.join(folder, 'fingerprint'), {recursive: true});
    fs.mkdirSync(path.join(folder, 'out'), {recursive: true});
    const base = {...copyBaseline({dir, units: unitFolders(dir)}), unfinished: await unfinishedUnits(dir, unitFolders(dir))};
    assert.deepEqual([...base.unfinished], [planned]);
    assert.equal(unfinishedUnit(folder), true);
    assert.equal(unfinishedUnit(path.join(dir, ...finished.split('/'))), false);
    // cargo compiles it in its folder.
    unit(dir, {pkg: 'xshell-macros', version: '0.2.7', hash: 'b7867340c3de0a2c'});
    assert.equal(judgeUnit(planned, base), null);
    assert.match(judgeUnit(planned, {...base, unfinished: new Set()}).why, /held this very unit/, 'without the claim-time finding it was refused');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('the guard judges only third-party units cargo compiled, and at a cold one kills the build and fails', async () => {
  const done = [], judged = [];
  const baseline = {dir: 'copy'};
  const guard = coldGuard({pid: 1}, {}, {copy: async () => baseline, judge: unit => { judged.push(unit); return unit.endsWith('cold') ? {crate: 'ryu 1.0.20', why: 'reasons'} : null; },
    kill: child => done.push(`kill ${child.pid}`), exit: status => done.push(`exit ${status}`), log: line => done.push(line)});
  await guard(['debug/build/a/fresh\t0\t0', 'debug/build/own/x\t1\t1', 'debug/build/run/x\t-\t0', '?/registry+x/lib:x:\t1\t0', 'debug/build/serde/new\t1\t0']);
  assert.deepEqual(judged, ['debug/build/serde/new']);
  await guard(['debug/build/ryu/cold\t1\t0', 'debug/build/z/after\t1\t0']);
  assert.deepEqual(judged, ['debug/build/serde/new', 'debug/build/ryu/cold']);
  assert.match(done[0], /^::error title=Cold Rust build refused::Cargo build refused as cold in copy: ryu 1\.0\.20 compiled though reasons\./);
  assert.deepEqual(done.slice(1), ['kill 1', 'exit 3']);
  await guard(['debug/build/q/later\t1\t0']);
  assert.equal(judged.length, 2, 'nothing more is judged once refused');
  const none = coldGuard({pid: 2}, {}, {copy: async () => null, judge: () => { throw new Error('judged'); }});
  await none(['debug/build/serde/new\t1\t0']);
});
