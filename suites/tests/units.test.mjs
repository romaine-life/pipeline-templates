import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {messageFilter, recordLines, summarize, unitOf, withMessages} from '../rust/units.mjs';
import {buildReport, reportBuild} from '../rust/cache.mjs';

const dir = path.resolve(os.tmpdir(), 'copy');
const at = (...parts) => path.join(dir, ...parts);
const artifact = (pkg, hash, {fresh, own = false}) => ({reason: 'compiler-artifact', fresh,
  package_id: own ? `path+file:///w#${pkg}@0.1.0` : `registry+https://github.com/rust-lang/crates.io-index#${pkg}@1.0.0`,
  target: {kind: ['lib'], name: pkg}, filenames: [at('debug', 'build', pkg, hash, 'out', `lib${pkg}-${hash}.rlib`)]});

test('the message format goes after the command, never after --', () => {
  assert.deepEqual(withMessages(['clippy', '-j', '4', '--', '-D', 'warnings']), ['clippy', '--message-format=json-render-diagnostics', '-j', '4', '--', '-D', 'warnings']);
  assert.deepEqual(withMessages(['fetch', '--locked']), ['fetch', '--locked']);
  assert.deepEqual(withMessages(['build', '--message-format=json']), ['build', '--message-format=json']);
});

test('a path in a unit folder names it, with a target folder or without', () => {
  assert.equal(unitOf(at('debug', 'build', 'aes', '652b3e6e192fb241', 'out', 'libaes.rlib'), dir), 'debug/build/aes/652b3e6e192fb241');
  assert.equal(unitOf(at('x86_64-pc-windows-msvc', 'release', 'build', 'build', '0123456789abcdef', 'out'), dir), 'x86_64-pc-windows-msvc/release/build/build/0123456789abcdef');
  assert.equal(unitOf(path.resolve(os.tmpdir(), 'elsewhere', 'ordos.exe'), dir), null);
});

// What cargo printed for a warm run: the workspace crate compiled, a dependency fresh, a build
// script's run, and a test's own output, which passes through.
test("cargo's messages go to the record and every other line through", () => {
  const out = [], recorded = [];
  const filter = messageFilter({out: text => out.push(text), record: lines => recorded.push(...lines), buildDir: dir});
  const lines = [artifact('aes', '652b3e6e192fb241', {fresh: true}), artifact('ordos', '0019723066a94df5', {fresh: false, own: true}),
    {reason: 'build-script-executed', package_id: 'registry+x#ring@0.17.0', out_dir: at('debug', 'build', 'ring', 'aaaaaaaaaaaaaaaa', 'out')}].map(m => JSON.stringify(m));
  filter.write(`${lines[0]}\r\n${lines[1].slice(0, 20)}`);
  filter.write(`${lines[1].slice(20)}\ntest a ... ok\n{"reason": not json\n${lines[2]}`);
  filter.end();
  assert.deepEqual(out, ['test a ... ok\n', '{"reason": not json\n']);
  assert.deepEqual(recorded, ['debug/build/aes/652b3e6e192fb241\t0\t0', 'debug/build/ordos/0019723066a94df5\t1\t1', 'debug/build/ring/aaaaaaaaaaaaaaaa\t-\t0']);
});

test('a run counts each crate once, compiled when any of its builds compiled it', () => {
  const text = [...recordLines(artifact('aes', '1111111111111111', {fresh: true}), dir), ...recordLines(artifact('aes', '1111111111111111', {fresh: false}), dir),
    ...recordLines(artifact('zip', '2222222222222222', {fresh: true}), dir), ...recordLines(artifact('ordos', '3333333333333333', {fresh: false, own: true}), dir),
    'debug/build/ring/4444444444444444\t-\t0', ''].join('\n');
  const summary = summarize(text);
  assert.deepEqual({...summary, units: summary.units.length}, {crates: 3, compiled: 2, deps: 2, depsCompiled: 1, units: 4});
});

test('a build is cold when it compiled most of its dependencies or its folder is new', () => {
  assert.equal(buildReport({crates: 2430, compiled: 2430, deps: 2348, depsCompiled: 2348}, {folder: dir, existed: true}).state, 'cold');
  assert.equal(buildReport({crates: 2430, compiled: 82, deps: 2348, depsCompiled: 0}, {folder: dir, existed: true}).state, 'warm');
  const fresh = buildReport({crates: 10, compiled: 1, deps: 9, depsCompiled: 0}, {folder: dir, existed: false});
  assert.deepEqual([fresh.state, fresh.expected], ['cold', 'cold']);
});

test('the report is a line, a marker line, a step output and the summary, and flags an unexpected cold build', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-report-'));
  try {
    const env = {GITHUB_OUTPUT: path.join(root, 'output'), GITHUB_STEP_SUMMARY: path.join(root, 'summary')}, logged = [];
    const report = buildReport({crates: 2430, compiled: 2430, deps: 2348, depsCompiled: 2348}, {folder: dir, existed: true});
    reportBuild(report, {env, log: line => logged.push(line)});
    assert.equal(logged[0], `Cargo build cold: compiled 2430 of 2430 crates (2348 of 2348 dependencies) in ${dir}`);
    assert.deepEqual(JSON.parse(logged[1].slice('CARGO_BUILD_V1 '.length)), report);
    assert.match(logged[2], /^::warning title=Cold Rust build::.*where a warm folder was expected$/);
    assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), `cargo-build=${JSON.stringify(report)}\n`);
    assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /^\*\*Cold where warm was expected\.\*\* Cargo build cold/);
    const quiet = [];
    reportBuild(buildReport({crates: 10, compiled: 1, deps: 9, depsCompiled: 0}, {folder: dir, existed: true}), {env: {}, log: line => quiet.push(line)});
    assert.equal(quiet.length, 2, 'a warm build has no warning');
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
