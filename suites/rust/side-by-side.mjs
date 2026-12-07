// A world members' test run's test programs, run side by side (PIPT-137). `cargo test` runs each
// test program in turn: batch 420's 162 Linux programs summed about 7.5 minutes, the slowest 94 s,
// so run together the step takes about as long as its slowest. cargo still builds everything and
// runs the doc tests; its runner (test-queue.mjs) hands each test program here instead of running
// it, exactly as cargo would have run it (its arguments, package folder and environment), and
// cargo goes straight on. Each queued program starts as soon as it is queued, while cargo is still
// handing over the rest and running the doc tests, at most `limit` at once (every core), the
// slowest of the last run first (`<build folder>.test-seconds.json`). Each program's output is
// printed whole when it ends, so programs' lines don't interleave. A test that clashes with
// another when run beside it (a fixed port, file or pipe) is fixed, not run alone (kb
// flaky-test-passes-fails-same-code-nothing).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const recorder = fileURLToPath(new URL('./test-queue.mjs', import.meta.url));

// A TOML literal string (no escapes: Windows paths go as they are).
const literal = text => {
  if (text.includes("'")) throw new Error(`path ${text} has a quote cargo's --config can't take literally`);
  return `'${text}'`;
};
// cargo's runner for every target this run builds for (the host): a cfg runner, which a
// [target.<triple>] runner would override, and no world config names one.
export const runnerConfig = (node = process.execPath, script = recorder) => `target.'cfg(all())'.runner=[${literal(node)}, ${literal(script)}]`;

// A program's name without cargo's hash and Windows' extension: `e2e_ai_sessions`.
export const programName = file => path.basename(file).replace(/\.exe$/i, '').replace(/-[0-9a-f]{16}$/, '');

const seconds = ms => Math.round(ms / 100) / 10;

// The test programs of one cargo run. env is the run's environment (its build folders are where
// a queued program comes from); begin() before cargo starts, finish() after it ends, which waits
// for every program queued and returns [{pkg, name, status, seconds}]. start (a program's run) and
// out (where output goes) are replaced in tests.
export function testPrograms({env = process.env, dir = process.cwd(), limit = os.availableParallelism(), tmp = env.RUNNER_TEMP || os.tmpdir(), start = startProgram, out = text => process.stdout.write(text), poll = 200} = {}) {
  const queue = path.join(tmp, `test-queue-${process.pid}-${Date.now()}.jsonl`);
  const build = env.CARGO_BUILD_BUILD_DIR ? path.resolve(env.CARGO_BUILD_BUILD_DIR) : null;
  const under = [...new Set([build, env.CARGO_TARGET_DIR && path.resolve(dir, env.CARGO_TARGET_DIR), path.resolve(dir, 'target')].filter(Boolean))];
  const timesFile = build ? `${build}.test-seconds.json` : null;
  let last = {};
  try { if (timesFile) last = JSON.parse(fs.readFileSync(timesFile, 'utf8')); } catch { /* no earlier run */ }
  let offset = 0, pending = [], running = new Set(), results = [], timer = null, began = 0, settle = null;
  const read = () => {
    let text;
    try { text = fs.readFileSync(queue, 'utf8'); } catch { return; }
    const end = text.lastIndexOf('\n') + 1;
    if (end <= offset) return;
    for (const line of text.slice(offset, end).split('\n')) {
      if (!line) continue;
      const item = JSON.parse(line);
      pending.push({...item, pkg: item.env.CARGO_PKG_NAME || '?', name: programName(item.program)});
    }
    offset = end;
    // Slowest of the last run first; one the last run didn't have goes before them all.
    const known = item => last[`${item.pkg}/${item.name}`] ?? Infinity;
    pending.sort((a, b) => known(b) - known(a));
    launch();
  };
  const launch = () => {
    while (pending.length && running.size < limit) {
      const item = pending.shift(), started = Date.now(), chunks = [];
      const child = start(item, chunk => chunks.push(chunk));
      running.add(child);
      child.done.then(status => {
        running.delete(child);
        const result = {pkg: item.pkg, name: item.name, status, seconds: seconds(Date.now() - started)};
        results.push(result);
        out(`== ${item.pkg} ${item.name}: ${status === 0 ? 'ok' : `FAILED (exit ${status})`}, ${result.seconds}s\n`);
        for (const chunk of chunks) out(chunk);
        launch();
        if (settle && !running.size && !pending.length) settle();
      });
    }
  };
  const killAll = () => { for (const child of running) child.kill(); };
  return {
    // What cargo's run takes: the runner, and the queue it writes to.
    args: ['--config', runnerConfig()],
    env: {CI_TEST_QUEUE: queue, CI_TEST_UNDER: JSON.stringify(under)},
    begin() {
      fs.writeFileSync(queue, '');
      offset = 0; pending = []; results = []; began = Date.now();
      timer = setInterval(read, poll);
      process.on('exit', killAll);
    },
    async finish() {
      clearInterval(timer);
      read();
      if (running.size || pending.length) await new Promise(resolve => { settle = resolve; });
      settle = null;
      process.removeListener('exit', killAll);
      fs.rmSync(queue, {force: true});
      if (results.length) {
        const summed = results.reduce((n, r) => n + r.seconds, 0), wall = seconds(Date.now() - began);
        const slowest = [...results].sort((a, b) => b.seconds - a.seconds).slice(0, 5).map(r => `${r.pkg} ${r.name} ${r.seconds}s`);
        out(`== test programs: ${results.length} side by side, at most ${limit} at once: ${summed.toFixed(0)}s of tests in ${wall}s from cargo's start; slowest ${slowest.join(', ')}\n`);
        if (timesFile) {
          try { fs.writeFileSync(timesFile, JSON.stringify(Object.fromEntries(results.map(r => [`${r.pkg}/${r.name}`, r.seconds])))); }
          catch (error) { out(`test programs' times not kept: ${error.message}\n`); }
        }
      }
      return results;
    },
  };
}

// One queued program, run as cargo would have: its arguments, folder and environment; stdout and
// stderr to collect, in the order they come. Returns {done: Promise<status>, kill}.
export function startProgram(item, collect) {
  let child;
  const done = new Promise(resolve => {
    try { child = spawn(item.program, item.args, {cwd: item.cwd, env: item.env, stdio: ['ignore', 'pipe', 'pipe']}); }
    catch (error) { collect(`${item.program}: ${error.message}\n`); resolve(101); return; }
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', error => { collect(`${item.program}: ${error.message}\n`); resolve(101); });
    child.on('close', (status, signal) => resolve(status ?? (signal ? 128 : 101)));
  });
  return {done, kill: () => { try { child?.kill(); } catch { /* gone */ } }};
}
