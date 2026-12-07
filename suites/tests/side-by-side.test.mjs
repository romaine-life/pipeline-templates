import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {programName, runnerConfig, testPrograms} from '../rust/side-by-side.mjs';
import {testAll} from '../rust/world.mjs';
import {readRecords} from '../rust/measure.mjs';

const recorder = fileURLToPath(new URL('../rust/test-queue.mjs', import.meta.url));
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'side-'));

test("a program's name drops cargo's hash and the extension", () => {
  assert.equal(programName('/b/debug/build/atuin/0123456789abcdef/out/e2e_ai_sessions-0123456789abcdef'), 'e2e_ai_sessions');
  assert.equal(programName(String.raw`D:\b\deps\kb-fedcba9876543210.exe`), 'kb');
});

test("cargo's runner is the recorder, for every target, as TOML literal strings", () => {
  assert.equal(runnerConfig('/usr/bin/node', '/ci/test-queue.mjs'), "target.'cfg(all())'.runner=['/usr/bin/node', '/ci/test-queue.mjs']");
  assert.throws(() => runnerConfig("/it's/node"), /quote/);
});

// The recorder, as cargo calls it: a program from the build folders is queued, not run; anything
// else (a doc test) is run and its status returned.
test('the recorder queues a test program and runs a doc test', () => {
  const dir = temp();
  try {
    const queue = path.join(dir, 'q.jsonl'), build = path.join(dir, 'build');
    const env = {...process.env, CI_TEST_QUEUE: queue, CI_TEST_UNDER: JSON.stringify([build]), CARGO_PKG_NAME: 'kb'};
    const queued = spawnSync(process.execPath, [recorder, path.join(build, 'debug', 'kb-0123456789abcdef'), '--quiet'], {cwd: dir, env, encoding: 'utf8'});
    assert.equal(queued.status, 0, queued.stderr);
    const item = JSON.parse(fs.readFileSync(queue, 'utf8'));
    assert.deepEqual([item.program, item.args, item.cwd, item.env.CARGO_PKG_NAME], [path.join(build, 'debug', 'kb-0123456789abcdef'), ['--quiet'], fs.realpathSync(dir), 'kb']);
    const doc = spawnSync(process.execPath, [recorder, process.execPath, '-e', 'process.exit(7)'], {cwd: dir, env, encoding: 'utf8'});
    assert.equal(doc.status, 7, 'run where it is, its status returned');
    assert.equal(fs.readFileSync(queue, 'utf8').trim().split('\n').length, 1);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

// A stand-in program run: ends when told, with the status given.
function fakeStart(log) {
  const ends = new Map();
  const start = (item, collect) => {
    log.push(`start ${item.name}`);
    collect(`output of ${item.name}\n`);
    let end;
    const done = new Promise(resolve => { end = resolve; });
    ends.set(item.name, end);
    return {done, kill() {}};
  };
  return {start, end: (name, status) => ends.get(name)(status)};
}
const queued = (queue, build, pkg, name) => fs.appendFileSync(queue, `${JSON.stringify({program: path.join(build, `${name}-0123456789abcdef`), args: [], cwd: '.', env: {CARGO_PKG_NAME: pkg}})}\n`);
const tick = () => new Promise(resolve => setTimeout(resolve, 30));

test('queued programs run side by side, at most limit at once, slowest of the last run first, and their times are kept', async () => {
  const dir = temp();
  try {
    const build = path.join(dir, 'copy');
    fs.writeFileSync(`${build}.test-seconds.json`, JSON.stringify({'a/quick': 1, 'a/slow': 90, 'b/mid': 20}));
    const log = [], printed = [], fake = fakeStart(log);
    const programs = testPrograms({env: {CARGO_BUILD_BUILD_DIR: build}, dir, limit: 2, tmp: dir, start: fake.start, out: text => printed.push(String(text)), poll: 5});
    assert.deepEqual(JSON.parse(programs.env.CI_TEST_UNDER)[0], path.resolve(build));
    programs.begin();
    for (const [pkg, name] of [['a', 'quick'], ['b', 'mid'], ['a', 'slow'], ['b', 'new']]) queued(programs.env.CI_TEST_QUEUE, build, pkg, name);
    await tick();
    assert.deepEqual(log, ['start new', 'start slow'], "a program the last run didn't have first, then the slowest; two at once");
    fake.end('new', 0);
    await tick();
    assert.deepEqual(log.slice(2), ['start mid']);
    const finished = programs.finish();
    fake.end('slow', 101); await tick();
    fake.end('mid', 0); await tick();
    fake.end('quick', 0);
    const results = await finished;
    assert.deepEqual(results.map(r => [r.pkg, r.name, r.status]), [['b', 'new', 0], ['a', 'slow', 101], ['b', 'mid', 0], ['a', 'quick', 0]]);
    assert.ok(printed.includes('== a slow: FAILED (exit 101), 0s\n') || printed.some(line => line.startsWith('== a slow: FAILED (exit 101)')));
    assert.ok(printed.indexOf('output of slow\n') === printed.findIndex(line => line.startsWith('== a slow')) + 1, "each program's output follows its own line, whole");
    assert.match(printed.at(-1), /^== test programs: 4 side by side, at most 2 at once/);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(`${build}.test-seconds.json`, 'utf8'))).sort(), ['a/quick', 'a/slow', 'b/mid', 'b/new']);
    assert.ok(!fs.existsSync(programs.env.CI_TEST_QUEUE), 'the queue goes');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

// testAll: cargo's run passes (each program was handed over), and a program that failed fails its
// package's member, named by package and program.
test("a test program that fails fails its member, though cargo's run passed", async () => {
  const members = [{repo: 'ix/kb'}, {repo: 'ix/atuin'}];
  const packagesOf = new Map([['ix/kb', ['kb']], ['ix/atuin', ['atuin', 'atuin-client']]]);
  const seen = [];
  const programs = {
    args: ['--config', 'RUNNER'], env: {CI_TEST_QUEUE: 'q'},
    begin() { seen.push('begin'); },
    async finish() { seen.push('finish'); return [{pkg: 'kb', name: 'kb', status: 0}, {pkg: 'atuin-client', name: 'e2e', status: 101}]; },
  };
  let args, env;
  const run = (given, options) => { args = given; env = options.env; seen.push('cargo'); return 0; };
  const outcome = await testAll(members, packagesOf, {dir: '.', patch: 'p.toml', run, env: {A: '1'}, programs});
  assert.deepEqual(seen, ['begin', 'cargo', 'finish']);
  assert.deepEqual(args.slice(0, 7), ['test', '--locked', '--no-fail-fast', '--config', 'p.toml', '--config', 'RUNNER']);
  assert.deepEqual(env, {A: '1', CI_TEST_QUEUE: 'q'});
  assert.deepEqual(Object.fromEntries(Object.entries(outcome).map(([repo, {result, failed}]) => [repo, [result, ...failed]])),
    {'ix/kb': ['pass'], 'ix/atuin': ['fail', 'atuin-client e2e']});
});

// A measured step (rust/measure.mjs, ORD-126) gets each program run side by side as a test record,
// and the wait for them after cargo as a span of its test run.
test('the programs run side by side are measured', async () => {
  const dir = temp(), file = path.join(dir, 'measure.jsonl'), was = process.env.CI_MEASURE;
  fs.writeFileSync(file, '');
  process.env.CI_MEASURE = file;
  try {
    const programs = {
      args: [], env: {CI_TEST_QUEUE: 'q'}, begin() {},
      async finish() { return [{pkg: 'kb', name: 'kb', status: 0, seconds: 1.5}, {pkg: 'atuin', name: 'e2e_ai_sessions', status: 0, seconds: 94}]; },
    };
    await testAll([{repo: 'ix/kb'}, {repo: 'ix/atuin'}], new Map([['ix/kb', ['kb']], ['ix/atuin', ['atuin']]]), {dir: '.', patch: 'p.toml', run: () => 0, env: {}, programs});
    const records = readRecords(file);
    assert.deepEqual(records.filter(r => r.kind === 'test').map(r => [r.name, r.end - r.start, r.status]), [['kb kb', 1500, 0], ['atuin e2e_ai_sessions', 94000, 0]]);
    assert.deepEqual(records.filter(r => r.kind === 'span').map(r => [r.phase, r.label]), [['test run', 'test programs after cargo']]);
  } finally {
    if (was === undefined) delete process.env.CI_MEASURE; else process.env.CI_MEASURE = was;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
