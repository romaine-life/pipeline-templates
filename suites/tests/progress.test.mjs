// A release build's log says its phases and cargo's progress as they happen (ORD-42).
import test from 'node:test';
import assert from 'node:assert/strict';
import {elapsed, phases} from '../progress.mjs';
import {cargoProgress, runCargo} from '../rust/progress.mjs';

test('durations read as a person would', () => {
  assert.equal(elapsed(3240), '3.2s');
  assert.equal(elapsed(245_000), '4m 05s');
  assert.equal(elapsed(3_725_000), '1h 02m');
});

test('phases say the plan, each start and end, and every time at the end', async () => {
  let clock = 0;
  const lines = [];
  await phases('release build (rust)', [
    {name: 'dependencies', run: () => { clock += 400; }},
    {name: 'rust build', run: async () => { clock += 61_000; }},
  ], {log: line => lines.push(line), now: () => clock});
  assert.deepEqual(lines, [
    'release build (rust): dependencies, rust build',
    '==> release build (rust) [1/2] dependencies',
    '<== release build (rust) [1/2] dependencies: done in 0.4s',
    '==> release build (rust) [2/2] rust build',
    '<== release build (rust) [2/2] rust build: done in 1m 01s',
    'release build (rust) done in 1m 01s: dependencies 0.4s, rust build 1m 01s',
  ]);
});

test('a failing phase is named with how long it ran, and its error goes on', async () => {
  let clock = 0;
  const lines = [];
  await assert.rejects(phases('rust build', [{name: 'cargo build', run: () => { clock += 5000; throw new Error('cargo exited 101'); }},
    {name: 'outputs', run: () => assert.fail('a later phase ran')}], {log: line => lines.push(line), now: () => clock}), /cargo exited 101/);
  assert.equal(lines.at(-1), '<== rust build [1/2] cargo build: failed after 5.0s');
});

// What cargo writes to a pipe under CARGO_TERM_PROGRESS_WHEN=always (cargo 1.100, read 2026-12-05):
// its own lines end in \n, each redraw of the bar is padded and ends in \r, and a line printed
// after a redraw writes over it.
const pad = ' '.repeat(40);
test('cargo: its lines pass through, the bar becomes the status line', () => {
  let clock = 0;
  const out = [];
  const progress = cargoProgress({out: text => out.push(text), now: () => clock});
  assert.equal(progress.status(), '[cargo] 0.0s in: nothing compiling yet');
  // Split mid-redraw, as a pipe can deliver it.
  progress.write(`   Compiling proc-macro2 v1.0.107\n    Building [   ] 0/29: proc-macro2(build.rs), quo`);
  progress.write(`te(build.rs)${pad}\r`);
  clock = 30_000;
  progress.write(`   Compiling ordos v0.1.0 (D:\\agents\\ordos)\n    Building [=>  ] 3/29: quote(build.rs), ordos(build)${pad}\r`);
  clock = 750_000;
  assert.deepEqual(out, ['   Compiling proc-macro2 v1.0.107\n', '   Compiling ordos v0.1.0 (D:\\agents\\ordos)\n']);
  assert.equal(progress.status(), '[cargo] 3/29 units built (10%), 12m 30s in; compiling quote(build.rs) 12m 30s, ordos(build) 12m 00s');
  progress.write(`    Building [====] 29/29${pad}\r    Finished \`release\` profile [optimized] target(s) in 12m 31s\r\n`);
  progress.end();
  assert.equal(out.at(-1), '    Finished `release` profile [optimized] target(s) in 12m 31s\n');
  assert.equal(progress.status(), '[cargo] 29/29 units built (100%), 12m 30s in');
});

test('cargo: a status line comes while nothing changes, and a failed build is an error', async () => {
  // A stand-in for cargo: one redraw, a pause longer than the interval, then the exit code asked for.
  const script = code => `process.stderr.write('    Building [ ] 1/2: slow${pad}\\r');setTimeout(()=>{process.stderr.write('error: it broke\\n');process.exit(${code})},800)`;
  const lines = [];
  await runCargo(['-e', script(0)], {command: process.execPath, every: 100, log: line => lines.push(line)});
  // The redraw's own line, at least one more during the pause, and the last at the end.
  const slow = lines.filter(line => /^\[cargo\] 1\/2 units built \(50%\), [\d.]+s in; compiling slow [\d.]+s$/.test(line));
  assert.ok(slow.length >= 3, `a status line at least every interval: ${JSON.stringify(lines)}`);
  await assert.rejects(runCargo(['-e', script(101)], {command: process.execPath, every: 100, log: () => {}}), /exited 101/);
});
