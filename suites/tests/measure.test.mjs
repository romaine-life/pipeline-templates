// A world batch job's measure (rust/measure.mjs, ORD-126): where its time went, and what it
// compiled against what the batch changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {binaryUnit, cargoTimeline, readDepInfo, costAgainstChange, depInfoFiles, fileKey, lockGraph, machineSummary, measureReport, phaseTimes,
  procRates, procSample, readRecords, reportLines, reportMeasure, runRecords, startMeasure, typeperfSample, unitPackage, usedUnits} from '../rust/measure.mjs';
import {lockMoved, lockPackages, previousCommits, touchedFiles} from '../rust/world.mjs';

const clockAt = values => { let i = 0; return () => values[Math.min(i++, values.length - 1)]; };

test("a cargo test run's units, build end and test executables are read off its stderr", () => {
  const out = [];
  // Each line read takes the next time; start is 0 and finish is the last.
  const timeline = cargoTimeline(['test'], {out: text => out.push(text), env: {}, now: clockAt([0, 1000, 3000, 5000, 9000, 9500, 12000, 20000, 21000])});
  timeline.write('   Compiling gostrings v0.1.0 (D:\\m\\gostrings)\n');                  // 1000
  timeline.write('    Building [=>  ] 3/10: gostrings, serde\r');                          // 3000
  timeline.write('    Building [==> ] 5/10: gostrings, ordos(bin)\r');                     // 5000: serde done
  timeline.write('    Building [===>] 9/10: ordos(bin)\r');                                // 9000: gostrings done
  timeline.write('     Running unittests src\\lib.rs (D:\\t\\deps\\gostrings-0a1b2c3d4e5f6a7b.exe)\n'); // 9500: build over, ordos(bin) still listed
  timeline.write('   Doc-tests gostrings\n');                                               // 12000
  const {run, units, tests} = timeline.finish(0);                                           // 20000
  assert.deepEqual(out, ['   Compiling gostrings v0.1.0 (D:\\m\\gostrings)\n', '     Running unittests src\\lib.rs (D:\\t\\deps\\gostrings-0a1b2c3d4e5f6a7b.exe)\n', '   Doc-tests gostrings\n']);
  assert.deepEqual(run, {command: 'test', start: 0, end: 20000, buildEnd: 9500, status: 0});
  assert.deepEqual(units.map(u => [u.name, u.start, u.end]).sort(), [['gostrings', 3000, 9000], ['ordos(bin)', 5000, 9500], ['serde', 3000, 5000]]);
  assert.deepEqual(tests.map(t => [t.name, t.start, t.end]), [['gostrings unittests src/lib.rs', 9500, 12000], ['gostrings doc-tests', 12000, 20000]]);
});

test("a run's spans split compile, link and test run at the last library and the first test", () => {
  const units = [{name: 'serde', start: 0, end: 4000}, {name: 'ring(build)', start: 0, end: 2000}, {name: 'ordos(bin)', start: 4000, end: 9000}];
  const spans = runRecords({command: 'test', start: 0, end: 15000, buildEnd: 9000, status: 0}, units, []).filter(r => r.kind === 'span');
  assert.deepEqual(spans.map(s => [s.phase, s.start, s.end]), [['compile', 0, 4000], ['link', 4000, 9000], ['test run', 9000, 15000]]);
  assert.deepEqual(runRecords({command: 'fetch', start: 0, end: 700, buildEnd: 700}, [], []).filter(r => r.kind === 'span').map(s => s.phase), ['fetch']);
  assert.deepEqual(runRecords({command: 'metadata', start: 0, end: 700, buildEnd: 700}, [], []).filter(r => r.kind === 'span').map(s => s.phase), ['other']);
  assert.ok(binaryUnit('atuin(test)') && binaryUnit('ordos(bin)') && binaryUnit('toy(bin test)') && !binaryUnit('ring(build)') && !binaryUnit('ring(build.rs)') && !binaryUnit('serde'));
});

test("the step's phases sum its spans, and the rest is other", () => {
  const records = [{kind: 'span', phase: 'fetch', start: 0, end: 10_000}, {kind: 'span', phase: 'compile', start: 10_000, end: 70_000}, {kind: 'span', phase: 'fetch', start: 70_000, end: 75_000}];
  assert.deepEqual(phaseTimes(records, 0, 100_000), {fetch: 15, compile: 60, link: 0, 'test run': 0, other: 25});
});

test('the machine is read from typeperf rows and /proc counters', () => {
  assert.equal(typeperfSample('"(PDH-CSV 4.0) (Pacific Standard Time)(480)","\\\\UPSTAIRSPC\\Memory\\Available MBytes"'), null);
  assert.deepEqual(typeperfSample('"12/07/2026 08:56:05.123","812.000000","21345.6","27.3"', 5), {at: 5, free: 812, faults: 21346, cpu: 27});
  const files = {
    '/proc/meminfo': 'MemTotal: 20000000 kB\nMemAvailable:    2048000 kB\n',
    '/proc/vmstat': 'pgfault 1\npgmajfault 500\n',
    '/proc/stat': 'cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 1 1 1\n',
  };
  const a = procSample(file => files[file], 0);
  assert.deepEqual(a, {at: 0, free: 2000, majfault: 500, busy: 200, total: 1000});
  assert.deepEqual(procRates(a, {at: 2000, free: 1500.4, majfault: 1500, busy: 700, total: 2000}), {at: 2000, free: 1500, faults: 500, cpu: 50});
  const summary = machineSummary([{at: 0, free: 900, faults: 10, cpu: 20}, {at: 5, free: 300, faults: 20000, cpu: 90}, {at: 10, free: 600, faults: 100, cpu: 40}], 2);
  assert.deepEqual(summary, {samples: 3, freeMin: 300, freeMedian: 600, faultsMax: 20000, faultsMedian: 100, cpuMean: 50, cpuMax: 90, series: [[0, 600, 10005, 55], [10, 600, 100, 40]]});
});

test('dep-info names every file rustc read, a space in a path escaped', () => {
  const text = 'D:\\t\\out\\gostrings-0a.d: D:\\m\\gostrings\\src\\lib.rs D:\\m\\gostrings\\README.md D:\\m\\my\\ file.rs\n\nD:\\m\\gostrings\\src\\lib.rs:\n\n# env-dep:CARGO_PKG_NAME=gostrings\n';
  assert.deepEqual(depInfoFiles(text), ['D:\\m\\gostrings\\src\\lib.rs', 'D:\\m\\gostrings\\README.md', 'D:\\m\\my file.rs']);
  assert.deepEqual(depInfoFiles('/t/out/x.d: /m/x/src/lib.rs\n'), ['/m/x/src/lib.rs']);
});

test("a file is keyed the same from a member's clone and from cargo's git checkout of it", () => {
  const clones = [['ix/gostrings', 'D:\\c\\ix\\gostrings']];
  assert.equal(fileKey('D:\\c\\ix\\gostrings\\README.md', clones), 'gostrings/readme.md');
  assert.equal(fileKey('C:/h/.cargo/git/checkouts/gostrings-0123456789abcdef/4874032/README.md', []), 'gostrings/readme.md');
  assert.equal(fileKey('C:\\rustup\\lib\\rustlib\\src\\core.rs', clones), null);
  assert.equal(unitPackage('debug/build/gostrings/011551f1a95253b0'), 'gostrings');
});

test("what a step compiled is weighed against the crates that read the batch's files and those depending on them", () => {
  const units = usedUnits([{kind: 'units', buildDir: 'B', lines: [
    'debug/build/gostrings/0000000000000001\t1\t1',  // reads README.md (include_str!)
    'debug/build/pull-request/0000000000000002\t1\t1', // depends on gostrings
    'debug/build/strip/0000000000000003\t1\t1',       // reads nothing touched, depends on nothing that does: the gap
    'debug/build/serde/0000000000000004\t0\t0',       // fresh
    'debug/build/ring/0000000000000005\t1\t0',        // an outside crate the lock moved
    'debug/build/ring/0000000000000006\t-\t0',        // its build script's run
  ]}]);
  assert.deepEqual([...units.keys()].length, 5);
  const depInfo = unit => unit.endsWith('01') ? ['D:\\c\\ix\\gostrings\\README.md', 'D:\\c\\ix\\gostrings\\src\\lib.rs'] : unit.endsWith('03') ? ['D:\\c\\ix\\strip\\src\\lib.rs'] : [];
  const packages = lockPackages(`version = 4
[[package]]
name = "gostrings"
version = "0.1.0"
source = "git+https://forgejo.romaine.life/ix/gostrings#aaa"
[[package]]
name = "pull-request"
version = "0.1.0"
source = "git+https://forgejo.romaine.life/ix/pull-request#bbb"
dependencies = ["gostrings"]
[[package]]
name = "strip"
version = "0.1.0"
source = "git+https://forgejo.romaine.life/ix/strip#ccc"
dependencies = ["serde"]
[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
[[package]]
name = "ring"
version = "0.17.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
`, 'https://forgejo.romaine.life');
  const cost = costAgainstChange(units, {changed: [{repo: 'ix/gostrings', from: 'aaa', files: ['README.md'], filesTotal: 1}], clones: [['ix/gostrings', 'D:\\c\\ix\\gostrings'], ['ix/strip', 'D:\\c\\ix\\strip']],
    graph: lockGraph([packages]), moved: ['ring'], depInfo});
  assert.deepEqual(cost, {files: 1, members: [{repo: 'ix/gostrings', from: 'aaa', total: 1, files: ['README.md']}], readers: ['gostrings'], dependents: 1, compiled: 4, thirdParty: 1, gap: ['strip']});
  assert.equal(costAgainstChange(units, {changed: [{repo: 'ix/gostrings'}], depInfo}), null);
});

test("the plan records each changed member's commit before the batch, and the outside crates the lock moved", () => {
  const base = 'https://forgejo.romaine.life';
  const before = `version = 4
[[package]]
name = "gostrings"
version = "0.1.0"
source = "git+https://forgejo.romaine.life/ix/gostrings#old"
[[package]]
name = "ring"
version = "0.17.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;
  const after = before.replace('#old', '#new').replace('0.17.0', '0.17.1');
  const world = previousCommits({members: [{repo: 'ix/gostrings', sha: 'new', changed: true}, {repo: 'ix/fresh', sha: 'f', changed: true}, {repo: 'ix/strip', sha: 's', changed: false}]}, before, base);
  assert.deepEqual(world.members.map(m => m.from), ['old', null, undefined]);
  assert.deepEqual(lockMoved(before, after, base), ['ring']);
  assert.deepEqual(lockMoved(before, before, base), []);
});

test("a job reads the files a changed member's commits touched as two whole trees", async () => {
  const trees = {old: new Map([['README.md', '1'], ['src/lib.rs', '2'], ['gone.rs', '3']]), new: new Map([['README.md', '9'], ['src/lib.rs', '2'], ['added.rs', '4']]), f: new Map([['a.rs', '1']])};
  const logged = [];
  const changed = await touchedFiles({members: [{repo: 'ix/gostrings', sha: 'new', from: 'old', changed: true}, {repo: 'ix/fresh', sha: 'f', from: null, changed: true},
    {repo: 'ix/broken', sha: 'x', from: 'y', changed: true}, {repo: 'ix/strip', changed: false}]},
  {treeOf: async (repo, sha) => { if (!trees[sha]) throw new Error('HTTP 500'); return trees[sha]; }, log: line => logged.push(line)});
  assert.deepEqual(changed.map(m => [m.repo, m.files, m.filesTotal]), [['ix/gostrings', ['README.md', 'added.rs', 'gone.rs'], 3], ['ix/fresh', ['a.rs'], 1], ['ix/broken', undefined, undefined]]);
  assert.match(logged[0], /ix\/broken: the files its commits touched can't be read \(HTTP 500\)/);
});

test('a step writes its records to one file, and its report to the log and its batch-cost output', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-'));
  const env = {RUNNER_TEMP: dir, GITHUB_OUTPUT: path.join(dir, 'out')};
  const {start, stop} = startMeasure('rust-windows', {env, dir});
  assert.ok(env.CI_MEASURE.startsWith(dir));
  const timeline = cargoTimeline(['test'], {out: () => {}, env, now: clockAt([start, start + 1000, start + 4000, start + 5000, start + 8000])});
  timeline.write('    Building [=> ] 1/2: gostrings\n');
  timeline.write('    Building [==>] 2/2: \n');
  timeline.write('     Running tests\\e2e.rs (D:\\t\\deps\\e2e-0a1b2c3d4e5f6a7b.exe)\n');
  timeline.finish(0);
  fs.appendFileSync(env.CI_MEASURE, `${JSON.stringify({kind: 'units', buildDir: 'B', lines: ['debug/build/gostrings/0000000000000001\t1\t1']})}\n`);
  fs.appendFileSync(env.CI_MEASURE, 'cut sh');
  const lines = [];
  const report = await reportMeasure({job: 'rust-windows', start, stop, env, log: line => lines.push(line), cost: async units => ({files: 1, members: [], readers: [], dependents: 0, compiled: units.size, thirdParty: 0, gap: ['gostrings']})});
  assert.equal(report.crates.compiled, 1);
  assert.deepEqual(report.units, [['gostrings', 3]]);
  assert.deepEqual(report.tests, [['e2e tests/e2e.rs', 3]]);
  assert.ok(lines.some(line => line.startsWith('BATCH_COST_V1 {')));
  assert.ok(lines.some(line => line.startsWith('::warning title=Compiled more than the change touched::1 crates compiled')));
  assert.match(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), /^batch-cost=\{"v":1,"job":"rust-windows"/);
  assert.equal(readRecords(env.CI_MEASURE).filter(r => r.kind === 'step').length, 1);
  fs.rmSync(dir, {recursive: true, force: true});
});

test("the log's report says each number with its time", () => {
  const report = measureReport([{kind: 'cargo', command: 'test', start: 0, end: 60_000, buildEnd: 50_000, status: 0}, {kind: 'span', phase: 'compile', start: 0, end: 50_000}], {job: 'release', start: 0, end: 70_000});
  const lines = reportLines(report);
  assert.match(lines[0], /^== where this step's time went \(.+ to .+, 1m 10s\)$/);
  assert.equal(lines[1], '  phases: compile 50.0s, other 20.0s');
  assert.match(lines[2], /cargo test \(1m 00s, exit 0\)$/);
});

test("a build's last units end at cargo's Finished line, not at the run's end", () => {
  const timeline = cargoTimeline(['build'], {out: () => {}, env: {}, now: clockAt([0, 1000, 4000, 30000])});
  timeline.write('    Building [=> ] 1/2: ordos(bin)\n');                                    // 1000
  timeline.write('    Finished `release` profile [optimized] target(s) in 4.00s\n');        // 4000
  const {run, units} = timeline.finish(0);                                                       // 30000
  assert.deepEqual(units.map(u => [u.name, u.start, u.end]), [['ordos(bin)', 1000, 4000]]);
  assert.equal(run.buildEnd, 4000);
});

test("a path package's dep-info, written relative to where cargo ran, resolves from there", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depinfo-'));
  const out = path.join(dir, 'debug', 'build', 'toy', '34c336706a2177de', 'out');
  fs.mkdirSync(out, {recursive: true});
  fs.writeFileSync(path.join(out, 'toy-34c336706a2177de.d'), `${out}${path.sep}toy-34c336706a2177de.d: src${path.sep}lib.rs src${path.sep}../README.md\n`);
  const cwd = path.join(dir, 'ws');
  assert.deepEqual(readDepInfo('debug/build/toy/34c336706a2177de', dir, cwd), [path.join(cwd, 'src', 'lib.rs'), path.join(cwd, 'README.md')]);
  assert.equal(fileKey(readDepInfo('debug/build/toy/34c336706a2177de', dir, cwd)[1], [['ix/toy', cwd]]), 'toy/readme.md');
  fs.rmSync(dir, {recursive: true, force: true});
});
