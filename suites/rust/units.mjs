// What a run's builds in a kept build folder did, read from cargo's own messages (PIPT-117): every
// unit each build used (a crate's library, test or build script, and a build script's run), whether
// cargo compiled it or found it fresh, and whether it is the run's own (a path package: the
// workspace, or a crate a group patches in) or a dependency (from a registry or git). With
// --message-format=json-render-diagnostics every unit a build uses, fresh or compiled, reports
// itself on stdout (compiler-artifact, build-script-executed), while diagnostics and "Compiling"
// lines stay on stderr as before. cache.mjs reads the record at the run's end and reports the
// build warm or cold.
//
// A run in a kept copy names its record in CI_CARGO_USES (cache.mjs cargoCache). cargoRecorded runs
// a building cargo command with the message format added, writes a line to the record for each
// unit a message names, and passes every other line of cargo's stdout (a test's output) through as
// it arrives; progress.mjs runCargo does the same. Without CI_CARGO_USES, or for a command that
// builds nothing, cargo runs as it always did.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {childEnvironment} from '../lib.mjs';
import {judgeUnit, killTree, watchedCopy} from './cold.mjs';
import {cargoTimeline, measureFile, measuredEnv, note} from './measure.mjs';

const building = new Set(['build', 'check', 'clippy', 'test', 'bench', 'doc', 'run', 'rustc', 'rustdoc', 'zigbuild']);
export const messageFormat = '--message-format=json-render-diagnostics';

// cargo's arguments with the message format added after the command, where cargo takes it (never
// after `--`, which passes it to the program).
export const withMessages = args => building.has(args[0]) && !args.some(arg => arg.startsWith('--message-format')) ? [args[0], messageFormat, ...args.slice(1)] : args;
export const builds = (args, env = process.env) => Boolean(env.CI_CARGO_USES) && building.has(args[0]);

// The unit folder a path lies in, relative to the build folder with forward slashes
// (`debug/build/aes/652b3e6e192fb241`), or null for a path outside one.
export function unitOf(file, buildDir) {
  const rel = path.relative(buildDir, file).split(path.sep).join('/');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return null;
  const match = rel.match(/^(.+?)\/build\/([^/]+)\/([0-9a-f]{16})(?:\/|$)/);
  return match ? `${match[1]}/build/${match[2]}/${match[3]}` : null;
}

// A message's record lines: `<unit folder>\t<built>\t<own>`. built is 1 when cargo compiled the
// unit, 0 when it was fresh, and - for a build script's run, which isn't a crate cargo compiles;
// own is 1 for a path package. A compiler-artifact message whose files lie outside any unit folder
// (an older layout) is still one crate, keyed by its package and target.
export function recordLines(message, buildDir) {
  if (!['compiler-artifact', 'build-script-executed'].includes(message.reason)) return [];
  const files = [...(message.filenames || []), message.executable, message.out_dir].filter(Boolean);
  const units = [...new Set(files.map(file => unitOf(file, buildDir)).filter(Boolean))];
  const own = String(message.package_id || '').startsWith('path+') ? 1 : 0;
  if (message.reason === 'build-script-executed') return units.map(unit => `${unit}\t-\t${own}`);
  const built = message.fresh ? 0 : 1;
  const keys = units.length ? units : [`?/${message.package_id}/${message.target?.kind?.join(',')}:${message.target?.name}:${(message.profile?.test ? 'test' : '')}`];
  return keys.map(unit => `${unit}\t${built}\t${own}`);
}

// Reads cargo's stdout as it arrives: a line that is one of cargo's messages goes to the record;
// any other line goes to out unchanged.
export function messageFilter({out, record, buildDir}) {
  let pending = '';
  function line(text) {
    if (text.startsWith('{"reason":')) {
      try { const lines = recordLines(JSON.parse(text), buildDir); if (lines.length) record(lines); return; }
      catch { /* not cargo's: pass it through */ }
    }
    out(`${text}\n`);
  }
  return {
    write(chunk) { const parts = (pending + chunk).split('\n'); pending = parts.pop(); for (const part of parts) line(part.replace(/\r$/, '')); },
    end() { if (pending) line(pending.replace(/\r$/, '')); pending = ''; },
  };
}

// The build folder cargo uses: build-dir where it is set, else the target folder.
export const buildFolder = (env = process.env) => path.resolve(env.CARGO_BUILD_BUILD_DIR || env.CARGO_TARGET_DIR || 'target');

// The filter writing to the run's record (CI_CARGO_USES) and passing other lines to write; each
// batch of record lines is also handed to recorded (coldGuard).
// A measured step (measure.mjs) is handed the same lines, with where cargo ran (cwd, which rustc's
// relative paths start from), for what its build compiled against what the batch changed.
export const recordingFilter = (env = process.env, write = text => process.stdout.write(text), recorded = null, cwd = process.cwd()) =>
  messageFilter({out: write, buildDir: buildFolder(env), record: lines => {
    fs.appendFileSync(env.CI_CARGO_USES, lines.map(line => `${line}\n`).join(''));
    if (measureFile(env)) note({kind: 'units', buildDir: buildFolder(env), cwd: path.resolve(cwd), lines}, env);
    recorded?.(lines);
  }});

// CI's cold check (cold.mjs judgeUnit, PIPT-134) on the build child is running: each third-party
// unit cargo compiled is judged against the claimed copy's baseline, and at a cold one the build's
// process tree is killed and this process exits 3, failing the job with the crate and the reason (its
// exit handlers still report the build and sweep the copy). Nothing is judged without a baseline
// (outside CI, a copy no run used, or CI_ALLOW_COLD).
// Units are judged in the order cargo reports them, each after the copy's baseline is read.
export const coldGuard = (child, env = process.env, {copy = watchedCopy, judge = judgeUnit, kill = killTree, exit = status => process.exit(status), log = console.log} = {}) => {
  let queue = Promise.resolve(), stopped = false;
  const check = async lines => {
    const compiled = lines.map(line => line.split('\t')).filter(([unit, built, own]) => built === '1' && own === '0' && !unit.startsWith('?/'));
    if (stopped || !compiled.length) return;
    const baseline = await copy();
    if (!baseline) return;
    for (const [unit] of compiled) {
      const cold = judge(unit, baseline, env);
      if (!cold) continue;
      stopped = true;
      log(`::error title=Cold Rust build refused::Cargo build refused as cold in ${baseline.dir}: ${cold.crate} compiled though ${cold.why}. A deliberate rebuild of the copy passes with CI_ALLOW_COLD set to the reason (PIPT-134).`);
      kill(child);
      exit(3);
      return;
    }
  };
  const guard = lines => { queue = queue.then(() => check(lines)).catch(error => log(`Cargo cold check failed: ${error.message}`)); return queue; };
  return guard;
};

// A run's record, summed: each crate (unit) once, compiled when any build of the run compiled it.
// {crates, compiled, deps, depsCompiled, units}: units every unit folder the run used.
export function summarize(text) {
  const seen = new Map(), units = new Set();
  for (const line of text.split('\n')) {
    const [unit, built, own] = line.split('\t');
    if (!unit || own === undefined) continue;
    if (!unit.startsWith('?/')) units.add(unit);
    if (built === '-') continue;
    const was = seen.get(unit);
    seen.set(unit, {built: (was?.built || false) || built === '1', own: own === '1'});
  }
  const all = [...seen.values()], deps = all.filter(unit => !unit.own);
  return {crates: all.length, compiled: all.filter(unit => unit.built).length, deps: deps.length, depsCompiled: deps.filter(unit => unit.built).length, units: [...units]};
}

// Runs cargo in cwd with env, its stdout read through the recording filter when it builds in a kept
// copy; resolves with its exit status.
// stderr, when given, is also handed each chunk of cargo's stderr, which still reaches the log.
// In a measured step (measure.mjs, CI_MEASURE) cargo's stderr is read too, its progress bar drawn
// and dropped, so the run's phases, units and test executables are timed; its other lines reach
// the log as before.
export function cargoRecorded(args, {cwd, env = process.env, stderr} = {}) {
  const tracked = builds(args, env), measured = Boolean(measureFile(env));
  return new Promise((resolve, reject) => {
    const child = spawn('cargo', tracked ? withMessages(args) : args, {cwd, env: measuredEnv(env), stdio: ['inherit', tracked ? 'pipe' : 'inherit', stderr || measured ? 'pipe' : 'inherit']});
    const filter = tracked ? recordingFilter(env, undefined, coldGuard(child, env), cwd ?? process.cwd()) : null;
    const timeline = measured ? cargoTimeline(args, {env}) : null;
    if (filter) { child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => filter.write(chunk)); }
    if (stderr || measured) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { if (timeline) timeline.write(chunk); else process.stderr.write(chunk); stderr?.(chunk); });
    }
    child.on('error', reject);
    child.on('close', status => { filter?.end(); timeline?.finish(status); resolve(status); });
  });
}

// As lib.mjs run('cargo', args, options): the job's environment, and an error when cargo fails.
export async function runCargoRecorded(args, options = {}) {
  const status = await cargoRecorded(args, {...options, env: childEnvironment(options.env)});
  if (status !== 0) throw new Error(`cargo exited ${status}`);
}
