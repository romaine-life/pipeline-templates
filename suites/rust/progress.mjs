// cargo's progress in a CI log (ORD-42). Cargo draws its progress bar ("Building [==> ] 12/340:
// the crates compiling now") only on a terminal, so a log shows one "Compiling X" line as each
// crate starts and nothing while it compiles: an hour-long build and a hung one read the same.
// CARGO_TERM_PROGRESS_WHEN=always makes cargo draw the bar anyway, redrawn in place with carriage
// returns; this reads those redraws off cargo's stderr and prints its own status line instead: how
// many of the build's units are done, how long the build has run, and what is compiling now with
// how long each has been at it. It prints one at least every minute, so a quiet log means the
// step itself stopped, and a build script that waits (ordos's crash helper waiting on a lock, run
// 5) shows as that one unit compiling for ever longer. Everything else cargo prints passes
// through as it was.
import {spawn} from 'node:child_process';
import {childEnvironment} from '../lib.mjs';
import {elapsed} from '../progress.mjs';
import {builds, coldGuard, recordingFilter, withMessages} from './units.mjs';
import {cargoTimeline, measureFile} from './measure.mjs';

const bar = /^\s*Building \[[^\]]*\]\s+(\d+)\/(\d+)(?::\s*(.*?))?\s*$/;
// Colour and erase-line sequences, should cargo send any.
const ansi = /\x1b\[[0-9;?]*[A-Za-z]/g;

// Reads cargo's stderr as it arrives: write(chunk) passes cargo's own lines to out and keeps the
// bar's state; status() is the line to print. `now` is a clock in milliseconds.
export function cargoProgress({out, now = Date.now} = {}) {
  const start = now(), since = new Map();
  let pending = '', done = 0, total = 0, active = [];
  function line(text) {
    text = text.replace(ansi, '').trimEnd();
    const drawn = text.match(bar);
    if (drawn) {
      done = Number(drawn[1]); total = Number(drawn[2]);
      active = drawn[3] ? drawn[3].split(', ').filter(Boolean) : [];
      const at = now();
      for (const name of [...since.keys()]) if (!active.includes(name)) since.delete(name);
      for (const name of active) if (!since.has(name)) since.set(name, at);
    } else if (text.trim()) out(`${text}\n`);
  }
  return {
    write(chunk) {
      const parts = (pending + chunk).split(/\r\n|\r|\n/);
      pending = parts.pop();
      for (const part of parts) line(part);
    },
    end() { if (pending) line(pending); pending = ''; },
    get done() { return done; },
    get total() { return total; },
    status() {
      const at = now(), took = elapsed(at - start);
      if (!total) return `[cargo] ${took} in: nothing compiling yet`;
      const units = `${done}/${total} units built (${Math.floor(done * 100 / total)}%), ${took} in`;
      if (!active.length) return `[cargo] ${units}`;
      const running = [...since].sort((a, b) => a[1] - b[1]).map(([name, from]) => `${name} ${elapsed(at - from)}`);
      return `[cargo] ${units}; compiling ${running.join(', ')}`;
    },
  };
}

// Runs cargo (or cargo-zigbuild) as lib.mjs run() does, with its progress read as above: a
// status line every `every` ms and at each tenth of the units, and one at the end. A build in a
// kept copy records the units it uses from cargo's messages (units.mjs, PIPT-116).
export function runCargo(args, {command = 'cargo', every = 60_000, env = {}, log = line => process.stderr.write(`${line}\n`)} = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = childEnvironment({...env, CARGO_TERM_PROGRESS_WHEN: 'always', CARGO_TERM_PROGRESS_WIDTH: '1000'});
    const tracked = builds(args, childEnv);
    const child = spawn(command, tracked ? withMessages(args) : args, {stdio: ['inherit', tracked ? 'pipe' : 'inherit', 'pipe'], env: childEnv});
    const messages = tracked ? recordingFilter(childEnv, undefined, coldGuard(child, childEnv)) : null;
    if (messages) { child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => messages.write(chunk)); }
    // A measured step (measure.mjs) times the run's units off the same bar.
    const timeline = measureFile(childEnv) ? cargoTimeline(args, {out: () => {}, env: childEnv}) : null;
    const progress = cargoProgress({out: text => process.stderr.write(text)});
    let tenth = 0, last = Date.now();
    const say = () => { log(progress.status()); last = Date.now(); };
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      progress.write(chunk);
      timeline?.write(chunk);
      const reached = progress.total ? Math.floor(progress.done * 10 / progress.total) : 0;
      if (reached > tenth && reached < 10) { tenth = reached; say(); }
    });
    const timer = setInterval(() => { if (Date.now() - last >= every) say(); }, Math.min(every, 5_000));
    child.on('error', error => { clearInterval(timer); reject(error); });
    child.on('close', status => {
      clearInterval(timer);
      messages?.end();
      progress.end();
      timeline?.finish(status);
      say();
      if (status !== 0) reject(new Error(`${command} exited ${status}`));
      else resolve();
    });
  });
}
