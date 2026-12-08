// The C suite's test job (ORD-132, ORD-129 phase 2): what a C component's pull request runs on
// each platform before it lands (kb c-world-verification). There is no world build before the
// C world is born (kb c-world-birth-playbook): each component's own tests, under the sanitizers,
// are its bar.
//
// 1. Ammon and the pinned toolchain (ammon.mjs), kept on the runner.
// 2. `ammon . --name <repository>`: the program, built with the house warnings as errors
//    (-std=c23 -Wall -Wextra -Werror -Wswitch-enum -pedantic-errors), and the tests built and
//    run under AddressSanitizer and UndefinedBehaviorSanitizer, which stops at its first finding
//    (-fno-sanitize-recover=all). Leaks fail a test on both platforms through the world's
//    allocator interface, which in test builds lists what is still live at exit and fails the run
//    (kb c-world-verification, c-world-memory-model): a test that exits non-zero fails this job,
//    so the suite needs nothing more for it. On Linux, LeakSanitizer is on too, for leaks in
//    outside libraries and the OS layer; Windows has none (the pinned llvm-mingw's ASan answers
//    detect_leaks=1 with "not supported on this platform", found by this suite 2026-12-08).
// 3. clang-tidy on every source file Ammon compiled, with the suite's checks (.clang-tidy),
//    every warning an error.
// 4. The house checker (ORD-131; kb c-world-zones-and-rules).
// 5. On Linux, the tests again under ThreadSanitizer (`--sanitize thread`), which Windows lacks.
//
// Every phase is timed, Ammon's steps with it, and the job ends with where its time went and a
// `C_COST_V1 <json>` line (the cost line a world batch's jobs print, rust/measure.mjs, ORD-125).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {buildJobs, childEnvironment, currentRepository, kept} from '../lib.mjs';
import {elapsed} from '../progress.mjs';
import {machineSummary, phaseTimes, readRecords, span, startMeasure, note, measureFile} from '../rust/measure.mjs';
import {ammonPin, ammonSource, buildAmmon, describe, installToolchain, runAmmon, toolchainPin} from './ammon.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const linux = process.platform === 'linux';

// The house checker the suite runs: a commit of its repository, once ORD-131 has one.
export const checkerPin = null;

// The sanitizers' settings for a test run: every finding printed with its stack; LeakSanitizer on
// Linux. Windows' ASan refuses detect_leaks=1 outright, so it is never named there.
export const sanitizerEnv = (platform = process.platform) => ({
  UBSAN_OPTIONS: 'print_stacktrace=1:halt_on_error=1',
  ASAN_OPTIONS: platform === 'linux' ? 'detect_leaks=1:abort_on_error=0' : 'abort_on_error=0',
  TSAN_OPTIONS: 'halt_on_error=1:second_deadlock_stack=1',
});

// The source files of a compile_commands.json that are the repository's own (not generated
// into out/), each once, relative to root.
export function ownSources(commands, root) {
  const files = new Set();
  for (const entry of commands) {
    const file = path.resolve(entry.directory || root, entry.file);
    const rel = path.relative(root, file).replaceAll('\\', '/');
    if (rel.startsWith('../') || rel.startsWith('out/') || path.isAbsolute(rel)) continue;
    files.add(rel);
  }
  return [...files].sort();
}

// clang-tidy on each file, `jobs` at once; resolves to the files that failed.
function tidy(clangTidy, files, {root, jobs}) {
  const config = path.join(here, '.clang-tidy'), failed = [];
  let next = 0, running = 0;
  return new Promise(resolve => {
    const start = () => {
      if (next >= files.length && running === 0) return resolve(failed);
      while (running < jobs && next < files.length) {
        const file = files[next++];
        running++;
        const child = spawn(clangTidy, ['-p', path.join(root, 'out'), `--config-file=${config}`, '--quiet', file], {cwd: root, env: childEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
        let text = '';
        child.stdout.on('data', chunk => { text += chunk; });
        child.stderr.on('data', chunk => { text += chunk; });
        child.on('close', status => {
          const lines = text.split(/\r?\n/).filter(line => line.trim() && !/^\d+ warnings? generated\.$/.test(line.trim()));
          if (status !== 0) failed.push(file);
          if (status !== 0 || lines.length) process.stdout.write(`${status === 0 ? '' : `clang-tidy: ${file}\n`}${lines.join('\n')}\n`);
          running--;
          start();
        });
      }
    };
    start();
  });
}

// The job's report from its records: phases, each Ammon run with its steps by kind and its
// slowest, the tests, the machine.
export function costReport(records, {job, start, end}) {
  const runs = records.filter(r => r.kind === 'ammon').map(r => {
    const byKind = {};
    for (const step of r.steps) {
      const entry = byKind[step.step] ??= {steps: 0, ran: 0, hits: 0, failed: 0, ms: 0};
      entry.steps++; entry.ms += step.ms;
      if (step.how === 'ran') entry.ran++; else if (step.how === 'hit') entry.hits++; else entry.failed++;
    }
    for (const entry of Object.values(byKind)) entry.ms = Math.round(entry.ms);
    return {label: r.label, start: r.start, end: r.end, status: r.status, summary: r.summary, byKind,
      slowest: r.steps.filter(step => step.step !== 'test').sort((a, b) => b.ms - a.ms).slice(0, 10).map(step => [`${step.step} ${step.label}`, Math.round(step.ms)]),
      tests: r.steps.filter(step => step.step === 'test').map(step => [step.label, Math.round(step.ms), step.how])};
  });
  return {v: 1, job, start, end, phases: phaseTimes(records, start, end), runs,
    checks: records.filter(r => r.kind === 'check').map(({name, status, files, failed, note: why}) => ({name, status, files, failed, note: why})),
    machine: machineSummary(records.filter(r => r.kind === 'machine'))};
}

const clock = ms => new Date(ms).toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: process.env.CI_LOCAL_ZONE || 'America/Los_Angeles'});
export function costLines(r) {
  const lines = [`== where this job's time went (${clock(r.start)} to ${clock(r.end)}, ${elapsed(r.end - r.start)})`];
  lines.push(`  phases: ${Object.entries(r.phases).filter(([, s]) => s).map(([phase, s]) => `${phase} ${elapsed(s * 1000)}`).join(', ') || 'none'}`);
  for (const run of r.runs) {
    const s = run.summary;
    lines.push(`  ${clock(run.start)} to ${clock(run.end)}  ${run.label} (${elapsed(run.end - run.start)}, exit ${run.status})${s ? `: ${s.steps} steps, ${s.hits} hits, ${s.ran} ran, ${s.failed} failed; keys ${s.keyMs} ms` : ''}`);
    const kinds = Object.entries(run.byKind).map(([kind, k]) => `${kind} ${k.ran} ran in ${elapsed(k.ms)}`).join(', ');
    if (kinds) lines.push(`    steps that ran, by kind (their own times, which overlap): ${kinds}`);
    if (run.slowest.length) lines.push(`    slowest: ${run.slowest.map(([name, ms]) => `${name} ${elapsed(ms)}`).join(', ')}`);
    if (run.tests.length) lines.push(`    tests: ${run.tests.map(([name, ms, how]) => `${name} ${how === 'hit' ? 'cached' : elapsed(ms)}${how === 'FAIL' ? ' FAILED' : ''}`).join(', ')}`);
  }
  for (const check of r.checks) lines.push(`  ${check.name}: ${check.status}${check.files !== undefined ? ` (${check.files} files${check.failed?.length ? `; failed: ${check.failed.join(', ')}` : ''})` : ''}${check.note ? `; ${check.note}` : ''}`);
  if (r.machine) lines.push(`  machine: free memory ${r.machine.freeMin} MB at least (median ${r.machine.freeMedian}), hard faults ${r.machine.faultsMax}/s at most, CPU ${r.machine.cpuMean}% on average (${r.machine.cpuMax}% at most)`);
  return lines;
}

async function phase(name, label, fn) {
  const start = Date.now();
  try { return await fn(); } finally { span(name, label, start, Date.now()); }
}

async function main() {
  const repository = currentRepository(), name = repository.split('/').pop(), root = process.cwd();
  const job = `c ${process.platform}`;
  const {start, stop} = startMeasure(job);
  const failures = [];
  try {
    const home = process.env.AMMON_HOME || kept('ammon');
    const env = {AMMON_HOME: home, ...sanitizerEnv()};
    const jobs = buildJobs();
    const source = await phase('fetch', 'Ammon source', () => ammonSource());
    const pin = toolchainPin(fs.readFileSync(path.join(source, 'toolchain.pin'), 'utf8'));
    console.log(describe(ammonPin, pin));
    const toolchain = await phase('fetch', 'toolchain', () => installToolchain(home, pin));
    console.log(toolchain.fetched ? `toolchain: fetched and unpacked into ${toolchain.dir}` : `toolchain: kept in ${toolchain.dir}`);
    const {ammon, built} = await phase('compile', 'Ammon', () => buildAmmon(source, toolchain.dir));
    console.log(built ? `Ammon: built ${ammon}` : `Ammon: kept ${ammon}`);

    const ammonRun = async (label, args) => {
      console.log(`\n== ${label}: ammon ${args.join(' ')}`);
      const at = Date.now();
      const result = await runAmmon(ammon, args, {cwd: root, env});
      const end = Date.now();
      span('build and test', label, at, end);
      note({kind: 'ammon', label, start: at, end, status: result.status, steps: result.steps, summary: result.summary});
      if (result.status !== 0) failures.push(`${label} (ammon exited ${result.status})`);
      // A run that built nothing proved nothing: the repository holds no component Ammon reads
      // (src/, test/), or Ammon read it wrong. Either way it isn't a pass.
      else if (!result.summary?.steps) failures.push(`${label} (Ammon found nothing to build: no src/*.c or test/*.c)`);
      else if (!result.steps.some(step => step.step === 'test')) failures.push(`${label} (no test ran: a component's tests are its bar, kb c-world-birth-playbook)`);
      return result;
    };
    const common = ['.', '--name', name, '-j', String(jobs)];
    await ammonRun(linux ? 'build, and tests under ASan, LSan and UBSan' : 'build, and tests under ASan and UBSan', common);

    // clang-tidy, from the compile commands Ammon writes for the program's build.
    await phase('check', 'clang-tidy', async () => {
      const commandsFile = path.join(root, 'out', 'compile_commands.json');
      if (!fs.existsSync(commandsFile)) {
        failures.push(`clang-tidy (Ammon ${ammonPin.commit.slice(0, 12)} wrote no out/compile_commands.json)`);
        note({kind: 'check', name: 'clang-tidy', status: 'not run', note: 'no out/compile_commands.json from Ammon'});
        return;
      }
      const files = ownSources(JSON.parse(fs.readFileSync(commandsFile, 'utf8')), root);
      console.log(`\n== clang-tidy: ${files.length} files`);
      if (!files.length) {
        failures.push('clang-tidy (the compile commands name none of the repository\'s files)');
        note({kind: 'check', name: 'clang-tidy', status: 'failed', files: 0, failed: []});
        return;
      }
      const failed = await tidy(path.join(toolchain.dir, 'bin', `clang-tidy${process.platform === 'win32' ? '.exe' : ''}`), files, {root, jobs: Number(jobs)});
      if (failed.length) failures.push(`clang-tidy (${failed.length} of ${files.length} files)`);
      note({kind: 'check', name: 'clang-tidy', status: failed.length ? 'failed' : 'passed', files: files.length, failed});
    });

    await phase('check', 'house checker', async () => {
      if (!checkerPin) {
        console.log('::warning title=House checker not run::No build of the house checker is pinned yet (ORD-131); this job ran no house rules.');
        note({kind: 'check', name: 'house checker', status: 'not run', note: 'none pinned yet (ORD-131)'});
      }
    });

    if (linux) await ammonRun('tests under TSan', [...common, '--sanitize', 'thread']);
  } catch (error) {
    failures.push(error.message);
    console.error(error.stack || error.message);
  } finally {
    stop?.();
    try {
      const file = measureFile();
      if (file) {
        const report = costReport(readRecords(file), {job, start, end: Date.now()});
        console.log('');
        for (const line of costLines(report)) console.log(line);
        const json = JSON.stringify(report);
        console.log(`C_COST_V1 ${json}`);
        if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `cost=${json}\n`);
      }
    } catch (error) { console.log(`The cost report failed: ${error.message}`); }
  }
  if (failures.length) {
    console.error(`\nFailed: ${failures.join('; ')}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
