// The C suite's test job (ORD-132, ORD-129 phase 2): what a C component's pull request runs on
// each platform before it lands (kb c-world-verification). There is no world build before the
// C world is born (kb c-world-birth-playbook): each component's own tests, under the sanitizers,
// are its bar.
//
// 1. Ammon and the pinned toolchain (ammon.mjs), kept on the runner.
// 2. `ammon . --name <owner/repo> [--with <use>=<folder>]... [--outside <file>]`: the
//    components it names in its `uses` file, resolved to a companion pull request, the world's
//    list or their main, and, when it or a use names a library, the world's outside list
//    (uses.mjs, ORD-154), and the program, built with the house warnings as errors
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
// 4. On a world component (a repository of the ix organization) alone: the house checker
//    (ORD-131; kb c-world-zones-and-rules), c-checker at the commit checker.mjs pins, on the
//    component's own files with their compile commands, and its prefix file. C outside the world
//    (Ammon, c-checker, anvil) keeps clang-tidy and the sanitizers but isn't held to the house
//    rules, as clang itself isn't. Each use the uses file names is checked against the headers
//    Ammon saw read.
// 5. On Linux, the tests again under ThreadSanitizer (`--sanitize thread`), which Windows lacks.
//
// Every phase is timed, Ammon's steps with it, and the job ends with where its time went and a
// `C_COST_V1 <json>` line (the cost line a world batch's jobs print, rust/measure.mjs, ORD-125).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {buildJobs, childEnvironment, currentRepository, kept, request, run} from '../lib.mjs';
import {elapsed} from '../progress.mjs';
import {machineSummary, phaseTimes, readRecords, span, startMeasure, note, measureFile} from '../rust/measure.mjs';
import {eventFirstFill, guardLines, runAmmon, setupAmmon, takesMachineHome, takesTestKey} from './ammon.mjs';
import {canonicalUses, checkUses, parseResolved, parseUses, placeUses, readUses, resolveUses, server, usesFile} from './uses.mjs';
import {worldComponent, worldOwners, worldRoot} from './list.mjs';
import {parseCompanions} from '../companions.mjs';
import {buildChecker, checkerArgs, checkerHome, checkerPin, checkerSource, componentFiles} from './checker.mjs';
import {config} from '../config.mjs';
import {testToolDefs} from '../conventions.mjs';
import {platformTools, testToolEnvironment} from '../rust/tools.mjs';

export {checkerPin};

const here = path.dirname(fileURLToPath(import.meta.url));
const linux = process.platform === 'linux';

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

// Every world component carries a `prefix` file at its root: one line, its names' prefix (such as
// gtabs_), empty for one whose names take none (ix/base). The house checker reads it, so a world
// repository without one is refused rather than slipping the prefix rule by leaving it out.
// Returns why it fails, or null.
export const prefixFile = 'prefix';
// A world component is a repository of the world's owner (ix, list.mjs worldComponent). Only a
// world component carries a prefix file and is held to the house checker (kb
// c-world-zones-and-rules); C past the fence (romaine-life/ammon, romaine-life/c-checker, anvil)
// keeps clang-tidy and the sanitizers.
export {worldOwners, worldComponent, worldRoot};
// A run that ran no test, where tests are the bar: every repository's but a world root's.
export const untested = (repository, result) => !worldRoot(repository) && !result.steps.some(step => step.step === 'test');

export function prefixProblem(repository, root) {
  if (!worldComponent(repository) || worldRoot(repository)) return null;
  const file = path.join(root, prefixFile);
  if (!fs.existsSync(file)) return `${prefixFile} (a world component carries a one-line ${prefixFile} file at its root, its names' prefix, empty for none; ${repository} has none)`;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim());
  if (lines.length > 1) return `${prefixFile} (one line, the names' prefix; ${repository}'s has ${lines.length})`;
  if (lines.length && /\s/.test(lines[0].trim())) return `${prefixFile} (a prefix has no spaces: ${lines[0].trim()})`;
  return null;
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

// An Ammon run's use of the house store, from an Ammon that reports it (romaine-life/ammon#44,
// ORD-1144): its hits, those another machine wrote, who wrote them (each writer, "<machine> <job>",
// with its count, the most first), and the test programs it linked whose runs then hit, which
// should be none. Null from an older Ammon.
export function storeCost(steps, summary) {
  if (summary?.storeHits === undefined) return null;
  const writers = new Map();
  for (const step of steps) if (step.writer !== undefined) writers.set(step.writer, (writers.get(step.writer) || 0) + 1);
  return {hits: summary.storeHits, elsewhere: summary.storeElsewhere, writers: [...writers].sort((a, b) => b[1] - a[1]).slice(0, 10),
    relinked: steps.filter(step => step.relinked).map(step => step.label)};
}

// The job's report from its records: phases, each Ammon run with its steps by kind and its
// slowest, the tests, its use of the house store, the machine.
export function costReport(records, {job, start, end}) {
  const runs = records.filter(r => r.kind === 'ammon').map(r => {
    const byKind = {};
    for (const step of r.steps) {
      const entry = byKind[step.step] ??= {steps: 0, ran: 0, hits: 0, failed: 0, ms: 0};
      entry.steps++; entry.ms += step.ms;
      if (step.how === 'ran') entry.ran++; else if (step.how === 'hit') entry.hits++; else entry.failed++;
    }
    for (const entry of Object.values(byKind)) entry.ms = Math.round(entry.ms);
    const run = {label: r.label, start: r.start, end: r.end, status: r.status, summary: r.summary, byKind,
      slowest: r.steps.filter(step => step.step !== 'test').sort((a, b) => b.ms - a.ms).slice(0, 10).map(step => [`${step.step} ${step.label}`, Math.round(step.ms)]),
      tests: r.steps.filter(step => step.step === 'test').map(step => [step.label, Math.round(step.ms), step.how])};
    const store = storeCost(r.steps, r.summary);
    if (store) run.store = store;
    return run;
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
    lines.push(`  ${clock(run.start)} to ${clock(run.end)}  ${run.label} (${elapsed(run.end - run.start)}, exit ${run.status})${s ? `: ${s.steps} steps, ${s.hits} hits, ${s.ran} ran, ${s.failed} failed; keys ${s.keyMs} ms${s.refused !== undefined ? `; the cold guard: ${s.explained} misses explained, ${s.refused} refused` : ''}` : ''}`);
    const kinds = Object.entries(run.byKind).map(([kind, k]) => `${kind} ${k.ran} ran in ${elapsed(k.ms)}`).join(', ');
    if (kinds) lines.push(`    steps that ran, by kind (their own times, which overlap): ${kinds}`);
    if (run.slowest.length) lines.push(`    slowest: ${run.slowest.map(([name, ms]) => `${name} ${elapsed(ms)}`).join(', ')}`);
    if (run.tests.length) lines.push(`    tests: ${run.tests.map(([name, ms, how]) => `${name} ${how === 'hit' ? 'cached' : elapsed(ms)}${how === 'FAIL' ? ' FAILED' : ''}`).join(', ')}`);
    if (run.store) {
      const st = run.store;
      lines.push(`    house store: ${st.hits} hits, ${st.elsewhere} written on another machine${st.writers.length ? `; writers: ${st.writers.map(([writer, n]) => `${writer} (${n})`).join(', ')}` : ''}`);
      if (st.relinked.length) lines.push(`    DEFECT, ${st.relinked.length} test program${st.relinked.length === 1 ? '' : 's'} linked whose run${st.relinked.length === 1 ? '' : 's'} then hit (should be 0, ORD-1144): ${st.relinked.join(', ')}`);
    }
  }
  for (const check of r.checks) lines.push(`  ${check.name}: ${check.status}${check.files !== undefined ? ` (${check.files} files${check.failed?.length ? `; failed: ${check.failed.join(', ')}` : ''})` : ''}${check.note ? `; ${check.note}` : ''}`);
  if (r.machine) lines.push(`  machine: free memory ${r.machine.freeMin} MB at least (median ${r.machine.freeMedian}), hard faults ${r.machine.faultsMax}/s at most, CPU ${r.machine.cpuMean}% on average (${r.machine.cpuMax}% at most)`);
  return lines;
}

export async function phase(name, label, fn) {
  const start = Date.now();
  try { return await fn(); } finally { span(name, label, start, Date.now()); }
}

// The runner's kept folder for Ammon's home (its toolchain and step cache). Ammon keys a test run
// by its inputs, not the environment, so a pass cached without the services (check-test-linux,
// whose live tests skip) would stand in for a run with them: check-services, whose services set
// CI_SERVICE_NETWORK (services.mjs serviceEnvironment), keeps a home of its own, where every
// cached test run had the services (ORD-550). Test tools (rust/tools.mjs) don't: a pass cached
// with no BASH_PATH, whose bash-comparison cases are refused, must never stand in for one judged
// against bash (ORD-859), so the tools a component's tests use go in its test runs' keys
// (testKey, Ammon's --test-key), and in nothing else's. A tool joining the world, or moving,
// reruns only its users' tests, in the home every other job warms (ORD-1072). An Ammon older
// than --test-key (ammon.mjs takesTestKey) still gets a home named by the tools, as before. An
// Ammon whose home is the machine's (ammon.mjs takesMachineHome) has no other, so check-services
// keys its runs apart instead (testKey's services); this name is only an older Ammon's.
const toolTag = name => `${name}${testToolDefs[name]?.version ? `-${testToolDefs[name].version}` : ''}`;
export const ammonHomeName = (env = process.env, tools = []) =>
  ['ammon', ...(env.CI_SERVICE_NETWORK ? ['services'] : []), ...[...tools].sort().map(toolTag)].join('-');
// A component's tools as its test runs' key text: each with its version, sorted, joined by +.
export const toolsKey = tools => [...tools].sort().map(toolTag).join('+');
// With services (an Ammon whose home is the machine's, which check-services shares with every other
// job), `services` joins the key text after the tools, so a run with them is never stood in for by
// one without, nor the other way (ORD-550).
export const testKey = (name, tools, services = false) => {
  const text = [toolsKey(tools), ...(services ? ['services'] : [])].filter(Boolean).join('+');
  return text ? ['--test-key', `${name}=${text}`] : [];
};

async function main() {
  // The component is named owner/repo, as the world's build names it (world.mjs worldArgs), so its
  // keys are the batch's and a batch hits what its pull requests compiled.
  const repository = currentRepository(), name = repository, root = process.cwd();
  const job = `c ${process.platform}`;
  const {start, stop} = startMeasure(job);
  const failures = [];
  // Where the uses are put for this job's builds, removed when it ends.
  let usesFolder = null;
  try {
    // The tools its test-tool- topics select for this platform's tests (rust/tools.mjs): bash on
    // Linux, ConPTY on Windows.
    const tools = platformTools(config().c?.testTools);
    const jobs = buildJobs();
    const {ammon, toolchain, release, env: homeVars} = await setupAmmon({phase, cwd: root,
      home: pin => process.env.AMMON_HOME || kept(ammonHomeName(process.env, takesTestKey(pin) ? [] : tools))});
    const keyed = takesTestKey(release) ? testKey(name, tools, takesMachineHome(release) && !!process.env.CI_SERVICE_NETWORK) : [];
    const env = {...homeVars, ...sanitizerEnv(), ...testToolEnvironment(tools)};
    const firstFill = eventFirstFill();
    const ammonRun = async (label, args) => {
      console.log(`\n== ${label}: ammon ${args.join(' ')}`);
      const at = Date.now();
      const result = await runAmmon(ammon, args, {cwd: root, env, release});
      const end = Date.now();
      span('build and test', label, at, end);
      note({kind: 'ammon', label, start: at, end, status: result.status, steps: result.steps, summary: result.summary});
      for (const line of guardLines(result, firstFill)) console.log(line);
      if (result.summary?.refused) failures.push(`${label} (the cache is cold: Ammon refused ${result.summary.refused} steps, kb run-build)`);
      else if (result.status !== 0) failures.push(`${label} (ammon exited ${result.status})`);
      // A run that built nothing proved nothing: the repository holds no component Ammon reads
      // (src/, test/), or Ammon read it wrong. Either way it isn't a pass.
      else if (!result.summary?.steps) failures.push(`${label} (Ammon found nothing to build: no src/*.c or test/*.c)`);
      else if (untested(repository, result)) failures.push(`${label} (no test ran: a component's tests are its bar, kb c-world-birth-playbook)`);
      return result;
    };
    const prefixed = prefixProblem(repository, root);
    if (prefixed) failures.push(prefixed);
    // The components it uses (uses.mjs): as the scope job resolved them, or resolved here when
    // it didn't (a planned run, pull-request check), each put where Ammon reads it.
    const usesText = fs.existsSync(path.join(root, usesFile)) ? fs.readFileSync(path.join(root, usesFile), 'utf8') : '';
    const declared = parseUses(usesText), libraries = readUses(usesText).libraries;
    let resolved = [];
    const withUses = await phase('fetch', 'uses', async () => {
      if (!declared.length && !libraries.length) return [];
      const token = process.env.PRIVATE_GIT_TOKEN;
      const uses = resolved = parseResolved(process.env.USES) ?? await resolveUses({repo: repository, text: usesText, companions: parseCompanions(), token});
      console.log(`\n== uses: ${uses.map(use => use.from === 'outside' ? `the world's outside list (${use.repo} ${use.sha.slice(0, 12)})` : `${use.repo} (${use.from === 'list' ? use.version : `${use.from} ${use.sha.slice(0, 12)}`})`).join(', ') || 'none'}${libraries.length ? `; libraries: ${libraries.join(', ')}` : ''}`);
      const folder = usesFolder = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'c-uses-'));
      const pull = async (list, into) => {
        const pulled = await runAmmon(ammon, ['pull', list, '--into', into, '--registry', server()], {cwd: root, env: {...env, AMMON_REGISTRY_TOKEN: token || ''}});
        if (pulled.status !== 0) throw new Error(`ammon pull of the listed uses exited ${pulled.status}`);
      };
      return placeUses(uses, {folder, token, pull, get: request});
    });
    const common = ['.', '--name', name, ...withUses, ...keyed, '-j', String(jobs)];
    const built = await ammonRun(linux ? 'build, and tests under ASan, LSan and UBSan' : 'build, and tests under ASan and UBSan', common);
    if (declared.length || built.components?.length) {
      const seen = checkUses(name, canonicalUses(declared, resolved), built.components || []);
      if (seen.unnamed.length && !worldRoot(repository)) failures.push(`${usesFile} (${name} reads headers of ${seen.unnamed.join(', ')}, which its ${usesFile} doesn't name)`);
      if (seen.unread.length) console.log(`::warning title=A use never read::${name}'s ${usesFile} names ${seen.unread.join(', ')}, whose headers nothing it compiled read`);
    }

    // clang-tidy, from the compile commands Ammon writes for the program's build.
    await phase('check', 'clang-tidy', async () => {
      const commandsFile = path.join(root, 'out', 'compile_commands.json');
      if (!fs.existsSync(commandsFile)) {
        failures.push(`clang-tidy (${release.name} wrote no out/compile_commands.json)`);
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

    // The house checker (checker.mjs), on the files Ammon compiled, each parsed with its command
    // from out/compile_commands.json. Built and its libclang fetched once per runner. On a world
    // component alone (worldComponent): outside the world it is neither fetched nor run.
    if (!worldComponent(repository)) {
      console.log(`\n== house checker: skipped (${repository} is outside the world: the house rules hold in the ix organization's repositories, kb c-world-zones-and-rules)`);
      note({kind: 'check', name: 'house checker', status: 'skipped', note: 'outside the world'});
    } else {
      const checkerEnv = {C_CHECKER_HOME: checkerHome()};
      // On Windows it finds mingw's headers through the pinned toolchain's bin on PATH.
      const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
      checkerEnv[pathKey] = `${path.join(toolchain.dir, 'bin')}${path.delimiter}${process.env[pathKey] || ''}`;
      const checker = await phase('fetch', 'house checker', async () => {
        const source = checkerSource();
        const {checker: program, built: made} = await buildChecker(ammon, source, {env: homeVars, toolchain: toolchain.dir});
        console.log(made ? `c-checker: built ${program}` : `c-checker: kept ${program}`);
        run(program, ['fetch'], {env: checkerEnv});
        return program;
      });
      await phase('check', 'house checker', async () => {
        const args = checkerArgs(componentFiles(root));
        console.log(`\n== house checker: c-checker ${args.join(' ')}`);
        const result = spawnSync(checker, args, {cwd: root, stdio: 'inherit', env: childEnvironment(checkerEnv), windowsHide: true});
        const status = result.error ? 'failed' : result.status === 0 ? 'passed' : 'failed';
        if (status === 'failed') failures.push(`house checker (c-checker ${checkerPin.commit.slice(0, 12)} exited ${result.error ? result.error.message : result.status}${result.status === 2 ? ': a file couldn\'t be checked' : ''})`);
        note({kind: 'check', name: 'house checker', status, files: args.filter(arg => /^(include|src|test)\//.test(arg)).length, failed: []});
      });
    }

    if (linux) await ammonRun('tests under TSan', [...common, '--sanitize', 'thread']);
  } catch (error) {
    failures.push(error.message);
    console.error(error.stack || error.message);
  } finally {
    stop?.();
    if (usesFolder) fs.rmSync(usesFolder, {recursive: true, force: true});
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
