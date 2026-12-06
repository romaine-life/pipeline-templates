import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {depInfoPaths, rerunPaths, unlisted} from '../rust/inputs-proof.mjs';
import {buildInputs} from '../build-inputs.mjs';

test("Cargo's dep-info and build script output name the files a build read", () => {
  assert.deepEqual(depInfoPaths('/t/deps/x.d: /r/src/main.rs /r/My\\ Docs/a.txt\n\n/r/src/main.rs:\n# env-dep:HOME=/root\n'), ['/t/deps/x.d', '/r/src/main.rs', '/r/My Docs/a.txt']);
  assert.deepEqual(depInfoPaths('C:\\t\\x.d: C:\\r\\src\\main.rs\r\n'), ['C:\\t\\x.d', 'C:\\r\\src\\main.rs']);
  assert.deepEqual(rerunPaths('cargo:rerun-if-changed=proto/a.proto\ncargo:warning=x\ncargo::rerun-if-changed=/abs/b\r\n'), ['proto/a.proto', '/abs/b']);
});
// The build proves the scope's inputs (PIPT-109): a file Cargo read that the scope doesn't count is
// one whose change alone would skip the tests.
test("a file this run's build read that the scope doesn't count is named; older records and other folders aren't read", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-repo-')), target = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-target-'));
  try {
    const files = ['Cargo.toml', 'build.rs', 'src/main.rs', 'assets/logo.png', 'proto/a.proto', 'notes.txt'];
    const text = {'Cargo.toml': '[package]\nname = "app"\n', 'build.rs': 'fn main() { println!("cargo:rerun-if-changed=proto/a.proto"); }\n', 'src/main.rs': 'fn main() {}\n'};
    for (const file of files) { fs.mkdirSync(path.dirname(path.join(repo, file)), {recursive: true}); fs.writeFileSync(path.join(repo, file), text[file] ?? 'x'); }
    const at = file => path.join(repo, file).replaceAll(' ', '\\ ');
    const write = (file, body, old = false) => { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, body); if (old) fs.utimesSync(file, new Date(1000), new Date(1000)); };
    const start = Date.now() - 1000;
    // A proc macro read assets/logo.png; the build script reruns on its proto and on notes.txt.
    write(path.join(target, 'debug/deps/app-0123.d'), `${path.join(target, 'debug/deps/app-0123.d')}: ${at('src/main.rs')} ${at('assets/logo.png')} /home/u/.cargo/registry/x.rs\n`);
    write(path.join(target, 'debug/build/app-0123456789abcdef/output'), 'cargo:rerun-if-changed=proto/a.proto\ncargo:rerun-if-changed=notes.txt\n');
    // Cargo 1.100's layout: build/<package>/<hash>/out/<crate>.d and run/stdout.
    write(path.join(target, 'debug/build/app/89ab/out/app-89ab.d'), `x: ${at('src/main.rs')}\n`);
    write(path.join(target, 'debug/build/app/cdef/run/stdout'), 'cargo::rerun-if-changed=assets\n');
    // An older run's record names a file no longer read.
    write(path.join(target, 'debug/deps/old-4567.d'), `x: ${at('notes.txt')}\n`, true);
    const read = file => fs.readFileSync(file, 'utf8');
    const {own, found} = buildInputs('rust', {files, read: file => text[file] ?? ''});
    const missing = unlisted({roots: [target], start, own, found, cwd: repo, files, read});
    assert.deepEqual(missing.map(item => item.file).sort(), ['assets/logo.png', 'notes.txt']);
    // Counted, they pass.
    assert.deepEqual(unlisted({roots: [target], start, own, found: [...found, 'assets/logo.png', 'notes.txt'], cwd: repo, files, read}), []);
    // Only the new layout's records, naming a folder: each file in it.
    fs.rmSync(path.join(target, 'debug/deps'), {recursive: true}); fs.rmSync(path.join(target, 'debug/build/app-0123456789abcdef'), {recursive: true});
    assert.deepEqual(unlisted({roots: [target], start, own, found, cwd: repo, files, read}).map(item => item.file), ['assets/logo.png']);
  } finally { fs.rmSync(repo, {recursive: true, force: true}); fs.rmSync(target, {recursive: true, force: true}); }
});
