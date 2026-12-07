import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {depInfoFiles, placeIn, reach, readsOf, rerunPaths} from '../rust/reads.mjs';

// A unit as Cargo's build-dir keeps it (rust 1.100, as on upstairspc's ix-ix check-test copy):
// <profile>/<package>/<hash>/fingerprint/<kind>-<name>, out/<name>-<hash>.d, run/stdout.
function unit(profile, pkg, hash, {kind, name = pkg, depInfo = null, stdout = null}) {
  const dir = path.join(profile, pkg, hash);
  fs.mkdirSync(path.join(dir, 'fingerprint'), {recursive: true});
  for (const file of [`${kind}-${name}`, `${kind}-${name}.json`, `dep-${kind}-${name}`, 'invoked.timestamp']) fs.writeFileSync(path.join(dir, 'fingerprint', file), '');
  if (depInfo) {
    fs.mkdirSync(path.join(dir, 'out'), {recursive: true});
    const out = path.join(dir, 'out', `${name}-${hash}`);
    fs.writeFileSync(`${out}.d`, `${out}.d: ${depInfo.join(' ')}\n\n${out}.rlib: ${depInfo.join(' ')}\n\n${depInfo.map(file => `${file}:`).join('\n')}\n`);
  }
  if (stdout !== null) {
    fs.mkdirSync(path.join(dir, 'run'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'run', 'stdout'), stdout);
  }
}

test("a dep-info file's first rule lists every file the unit read, a space in a path escaped", () => {
  const text = 'D:\\agents\\copy\\debug\\build\\logline/cbe0\\out\\logline-cbe0.d: ix\\logline\\rust\\src\\lib.rs ix\\logline\\My\\ Notes.md\n\nix\\logline\\rust\\src\\lib.rs:\n';
  assert.deepEqual(depInfoFiles(text), ['ix\\logline\\rust\\src\\lib.rs', 'ix\\logline\\My Notes.md']);
  assert.deepEqual(depInfoFiles(''), []);
});

test("a build script's run reruns on its rerun-if-changed paths, or on its whole package when it said nothing", () => {
  assert.deepEqual(rerunPaths('cargo:rerun-if-changed=build.rs\ncargo::rerun-if-changed=../c/x.h\ncargo:rustc-cfg=x\n'), {paths: ['build.rs', '../c/x.h'], said: true});
  // tuimail's: an env var alone, so no file reruns it.
  assert.deepEqual(rerunPaths('cargo::rustc-check-cfg=cfg(greenmail)\ncargo::rerun-if-env-changed=GREENMAIL_CERT\n'), {paths: [], said: true});
  assert.deepEqual(rerunPaths('cargo:rustc-cfg=x\n'), {paths: [], said: false});
});

test("a path is placed in a member by its owner/name, relative to the members' workspace or inside an absolute clone path", () => {
  const repos = new Set(['ix/logline', 'ix/at-language']);
  assert.deepEqual(placeIn('ix\\logline\\rust\\src\\lib.rs', repos), {repo: 'ix/logline', file: 'rust/src/lib.rs'});
  assert.deepEqual(placeIn('D:\\agents\\ci\\cache\\cargo-members\\ab12\\_group\\ix\\logline\\src\\lib.rs', repos), {repo: 'ix/logline', file: 'src/lib.rs'});
  assert.deepEqual(placeIn('/opt/hostedtoolcache/members/_group/IX/Logline/src/lib.rs', repos), {repo: 'ix/logline', file: 'src/lib.rs'});
  // A build script's relative path, from its package folder.
  assert.deepEqual(placeIn('../c/lexer.c', repos, 'ix/at-language/rust'), {repo: 'ix/at-language', file: 'c/lexer.c'});
  // A crates.io crate or a git checkout names no member.
  assert.equal(placeIn('C:\\Users\\ci\\.cargo\\registry\\src\\index.crates.io-1949cf8c6b5b557f\\serde-1.0.0\\src\\lib.rs', repos), null);
  assert.equal(placeIn('C:\\Users\\ci\\.cargo\\git\\checkouts\\logline-0123456789abcdef\\abc1234\\src\\lib.rs', repos), null);
  assert.equal(placeIn('ix\\other\\src\\lib.rs', repos), null);
});

test("a member's reads are split into what units others link read and what only its tests and programs read", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-reads-'));
  try {
    const profile = path.join(tmp, 'debug', 'build');
    unit(profile, 'logline', 'a1', {kind: 'lib', depInfo: ['ix\\logline\\src\\lib.rs', 'ix\\logline\\src\\fmt.rs', 'ix\\logline\\README.md']});
    // Two units of one package (two feature sets): both count.
    unit(profile, 'logline', 'a2', {kind: 'lib', depInfo: ['ix\\logline\\src\\lib.rs', 'ix\\logline\\src\\json.rs']});
    unit(profile, 'logline', 'a3', {kind: 'test-lib', depInfo: ['ix\\logline\\src\\lib.rs', 'ix\\logline\\src\\tests.rs']});
    unit(profile, 'logline', 'a4', {kind: 'test-integration-test', name: 'round', depInfo: ['ix\\logline\\tests\\round.rs', 'ix\\logline\\tests\\data\\a.json']});
    // at-language's build script reads ../c, as it says; tuimail's reruns on an env var alone; kb's
    // says nothing, so its whole package reruns it.
    unit(profile, 'at-language', 'b1', {kind: 'build-script-build-script', name: 'build', depInfo: ['ix\\at-language\\rust\\build.rs']});
    unit(profile, 'at-language', 'b2', {kind: 'run-build-script-build-script', name: 'build', stdout: 'cargo:rerun-if-changed=build.rs\ncargo:rerun-if-changed=../c\n'});
    unit(profile, 'tuimail', 'c1', {kind: 'build-script-build-script', name: 'build', depInfo: ['ix\\tuimail\\build.rs']});
    unit(profile, 'tuimail', 'c2', {kind: 'run-build-script-build-script', name: 'build', stdout: 'cargo::rerun-if-env-changed=GREENMAIL_CERT\n'});
    unit(profile, 'kb', 'd1', {kind: 'build-script-build-script', name: 'build', depInfo: ['ix\\kb\\build.rs']});
    unit(profile, 'kb', 'd2', {kind: 'run-build-script-build-script', name: 'build', stdout: 'cargo:rustc-cfg=x\n'});
    unit(profile, 'serde', 'e1', {kind: 'lib', depInfo: ['C:\\registry\\serde-1.0.0\\src\\lib.rs']});
    // The world root's build script (ix/assemble) names each member file it reads, absolute: a
    // data folder of music-core's, which no compiled unit of music-core reads.
    unit(profile, 'ordos', 'f1', {kind: 'run-build-script-build-script', name: 'build', stdout: 'cargo:rerun-if-changed=D:\\copy\\_group\\ix\\music-core\\data\ncargo:rerun-if-changed=/opt/members/_group/ix/music-core/ordos.toml\n'});
    const reads = readsOf([profile, path.join(tmp, 'missing')], ['ix/logline', 'ix/at-language', 'ix/tuimail', 'ix/kb', 'ix/new', 'ix/music-core'], {log: () => {}});
    assert.equal(reach(reads.get('ix/music-core'), ['data/model.onnx']).level, 'lib');
    assert.equal(reach(reads.get('ix/music-core'), ['ordos.toml']).level, 'lib');
    assert.equal(reach(reads.get('ix/music-core'), ['README.md']).level, null);
    const logline = reads.get('ix/logline');
    assert.deepEqual([...logline.lib].sort(), ['README.md', 'src/fmt.rs', 'src/json.rs', 'src/lib.rs']);
    assert.deepEqual([...logline.own].sort(), ['src/lib.rs', 'src/tests.rs', 'tests/data/a.json', 'tests/round.rs']);
    assert.equal(reads.get('ix/new').built, false);

    // The decisions a world batch makes from them.
    assert.equal(reach(logline, ['.forgejo/workflows/ci.yml', 'docs/guide.md']).level, null);
    // logline's README is include_str!'d into its library, so it reaches its readers.
    assert.deepEqual(reach(logline, ['README.md']), {level: 'lib', why: 'README.md'});
    assert.deepEqual(reach(logline, ['tests/round.rs', 'CHANGELOG.md']), {level: 'own', why: 'tests/round.rs'});
    assert.deepEqual(reach(logline, ['src/tests.rs']), {level: 'own', why: 'src/tests.rs'});
    assert.equal(reach(logline, ['Cargo.lock']).level, 'own');
    assert.equal(reach(logline, ['src/fmt.rs', 'tests/round.rs']).level, 'lib');
    // A manifest anywhere in the member reaches its readers: features, dependencies, the version.
    assert.equal(reach(logline, ['cli/Cargo.toml']).level, 'lib');
    assert.equal(reach(reads.get('ix/at-language'), ['c/lexer.c']).level, 'lib');
    assert.equal(reach(reads.get('ix/at-language'), ['rust/build.rs']).level, 'lib');
    assert.equal(reach(reads.get('ix/at-language'), ['README.md']).level, null);
    assert.equal(reach(reads.get('ix/tuimail'), ['assets/logo.txt']).level, null);
    assert.equal(reach(reads.get('ix/kb'), ['assets/logo.txt']).level, 'lib');
    // What the copy never built, or files that couldn't be read, reach as far as a change can.
    assert.equal(reach(reads.get('ix/new'), ['README.md']).level, 'lib');
    assert.equal(reach(logline, null).level, 'lib');
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});
