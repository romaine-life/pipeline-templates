// Where a world batch job's time went, and what it cost against what the batch changed (ORD-125
// piece 1, ORD-126). Nelson, 2026-12-07: a world change costs what it touched, and the batch is
// measured "as one package". Every job of a world batch that builds (rust/group.mjs test on each
// platform, release/world-release.mjs build) records here, as it runs:
// - its phases: fetch (member clones, batch commits, cargo fetch), compile (until the last library
//   crate a cargo run builds is done), link (from then to the build's end: only binaries and test
//   executables are left, their codegen and link), test run (cargo test running the executables),
//   and other (the rest of the step: metadata, planning);
// - each crate cargo compiled, with how long it took, read off cargo's progress bar, which lists
//   the units compiling now (rust/progress.mjs); a unit no redraw caught (under ~0.1 s) has no time;
// - each test executable and doc-test group, with how long it ran;
// - the machine's state every few seconds: free memory, pages read from disk (hard faults) a
//   second, and CPU busy;
// - what it compiled against what the batch changed: the files each changed member's commits
//   touched (the plan's world output, rust/world.mjs touchedFiles), the crates whose dep-info (the
//   list of every file rustc read, include_str! included) names one of them, the crates depending
//   on those, and every other crate compiled: a gap, reported as a defect.
//
// The step's processes (a release build runs build.mjs as a child) append records to one file
// that CI_MEASURE names, one JSON object a line; the step's own process starts it (startMeasure)
// and reads it at the end (reportMeasure), which prints the numbers with their times and a
// `BATCH_COST_V1 <json>` line, and writes the step's `batch-cost` output, which `pull-request
// change` reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {elapsed} from '../progress.mjs';

export const measureFile = (env = process.env) => env.CI_MEASURE || null;

// One record into the step's file; nothing without CI_MEASURE, and a write that fails is dropped:
// measuring never fails a build.
export function note(record, env = process.env) {
  const file = measureFile(env);
  if (!file) return;
  try { fs.appendFileSync(file, `${JSON.stringify(record)}\n`); } catch { /* measuring never fails a build */ }
}
export const span = (phase, label, start, end = Date.now(), env = process.env) => note({kind: 'span', phase, label, start, end}, env);
// fn run as one span of phase.
export async function timed(phase, label, fn, env = process.env) {
  const start = Date.now();
  try { return await fn(); } finally { span(phase, label, start, Date.now(), env); }
}

// ---- one cargo run ----

const bar = /^\s*Building \[[^\]]*\]\s+(\d+)\/(\d+)(?::\s*(.*?))?\s*$/;
const ansi = /\x1b\[[0-9;?]*[A-Za-z]/g;
// `Running unittests src/lib.rs (target/debug/deps/gostrings-0a1b2c3d4e5f6a7b.exe)`, `Running
// tests/e2e.rs (...)`, `Doc-tests gostrings`.
const running = /^\s*Running (.+?) \((.+)\)\s*$/, doctests = /^\s*Doc-tests (\S+)\s*$/;
// `Finished `test` profile [unoptimized + debuginfo] target(s) in 4.12s`: the build is over.
const finished = /^\s*Finished [`'"]?\w+[`'"]? profile/;
// A unit the bar names with a suffix is a build script or a binary: `ordos(bin)`, `atuin(test)`,
// `toy(bin test)`, `ring(build)`, `ring(build.rs)`; a library has none.
export const binaryUnit = name => /\((?:[^)]*\s)?(?:bin|test|example|bench)(?:\s[^)]*)?\)$/.test(name);
const testName = (what, exe) => `${path.basename(exe.replace(/\\/g, '/')).replace(/(\.exe)?$/, '').replace(/-[0-9a-f]{16}$/, '')} ${what.replace(/\\/g, '/')}`;

// Reads one cargo run's stderr: cargo's own lines go to out unchanged, the bar's redraws are
// read and dropped, and the run's units and test executables are timed. finish(status) writes the
// run's records and returns them. now: a clock in milliseconds.
export function cargoTimeline(args, {out = text => process.stderr.write(text), now = Date.now, env = process.env} = {}) {
  const start = now(), since = new Map(), units = [], tests = [];
  let pending = '', buildEnd = null, test = null;
  const endTest = at => { if (test) { tests.push({...test, end: at}); test = null; } };
  // Cargo stops drawing its bar when the build ends, so what it last listed ends there too.
  const endBuild = at => {
    if (buildEnd !== null) return;
    buildEnd = at;
    for (const [name, from] of since) units.push({name, start: from, end: at});
    since.clear();
  };
  function line(raw) {
    const text = raw.replace(ansi, '').trimEnd(), at = now();
    const drawn = text.match(bar);
    if (drawn) {
      const active = drawn[3] ? drawn[3].split(', ').map(name => name.trim()).filter(Boolean) : [];
      for (const [name, from] of [...since]) if (!active.includes(name)) { units.push({name, start: from, end: at}); since.delete(name); }
      for (const name of active) if (!since.has(name)) since.set(name, at);
      return;
    }
    if (finished.test(text)) endBuild(at);
    const ran = text.match(running), doc = text.match(doctests);
    if (ran || doc) {
      endBuild(at);
      endTest(at);
      // With the test programs run side by side (side-by-side.mjs, CI_TEST_QUEUE), cargo only
      // hands each one over: they are timed by programsRan, and only the doc tests here.
      if (!(ran && env.CI_TEST_QUEUE)) test = {name: ran ? testName(ran[1], ran[2]) : `${doc[1]} doc-tests`, start: at};
    }
    if (text.trim()) out(`${text}\n`);
  }
  return {
    write(chunk) {
      const parts = (pending + chunk).split(/\r\n|\r|\n/);
      pending = parts.pop();
      for (const part of parts) line(part);
    },
    finish(status) {
      if (pending) line(pending);
      pending = '';
      const end = now();
      for (const [name, from] of since) units.push({name, start: from, end});
      since.clear();
      endTest(end);
      const run = {command: args[0], start, end, buildEnd: buildEnd ?? end, status};
      for (const record of runRecords(run, units, tests)) note(record, env);
      return {run, units, tests};
    },
  };
}

// A cargo run's records: the run, its spans by phase, each unit and each test executable.
export function runRecords(run, units, tests) {
  const records = [{kind: 'cargo', ...run}];
  const label = `cargo ${run.command}`;
  if (run.command === 'fetch') records.push({kind: 'span', phase: 'fetch', label, start: run.start, end: run.end});
  else if (['build', 'check', 'clippy', 'test', 'bench', 'rustc', 'zigbuild', 'doc'].includes(run.command)) {
    const libsDone = units.filter(unit => !binaryUnit(unit.name)).reduce((last, unit) => Math.max(last, unit.end), run.start);
    const compiled = Math.min(Math.max(libsDone, run.start), run.buildEnd);
    records.push({kind: 'span', phase: 'compile', label, start: run.start, end: compiled});
    if (run.buildEnd > compiled) records.push({kind: 'span', phase: 'link', label, start: compiled, end: run.buildEnd});
    if (run.end > run.buildEnd) records.push({kind: 'span', phase: 'test run', label, start: run.buildEnd, end: run.end});
  } else records.push({kind: 'span', phase: 'other', label, start: run.start, end: run.end});
  for (const unit of units) records.push({kind: 'unit', ...unit});
  for (const test of tests) records.push({kind: 'test', ...test});
  return records;
}

// The test programs a run ran side by side (side-by-side.mjs testPrograms' finish(): [{pkg, name,
// status, seconds}]), each a test record, and the wait for the last of them after cargo ended
// (since: when cargo ended) a span of the test run.
export function programsRan(results, since, env = process.env) {
  for (const r of results) note({kind: 'test', name: `${r.pkg} ${r.name}`, start: 0, end: Math.round(r.seconds * 1000), status: r.status}, env);
  span('test run', 'test programs after cargo', since, Date.now(), env);
}

// The environment a measured cargo run gets: cargo draws its bar on a pipe too, wide enough to
// name every unit compiling.
export const measuredEnv = env => measureFile(env) ? {...env, CARGO_TERM_PROGRESS_WHEN: 'always', CARGO_TERM_PROGRESS_WIDTH: '1000'} : env;

// ---- the machine ----

// The machine's state every `every` ms, into the step's file: free memory (MB), pages read from
// disk a second (hard faults), and CPU busy (%). Windows reads them from typeperf, which stops by
// itself after `hours` should this process die without stopping it; Linux from /proc. Returns
// stop().
export function sampleMachine({every = 5000, hours = 4, env = process.env, platform = process.platform} = {}) {
  if (!measureFile(env)) return () => {};
  if (platform === 'win32') {
    let child;
    try {
      child = spawn('typeperf', ['\\Memory\\Available MBytes', '\\Memory\\Pages Input/sec', '\\Processor(_Total)\\% Processor Time',
        '-si', String(Math.max(1, Math.round(every / 1000))), '-sc', String(Math.round(hours * 3600_000 / every))], {stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true});
    } catch { return () => {}; }
    child.on('error', () => {});
    let pending = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const parts = (pending + chunk).split(/\r?\n/);
      pending = parts.pop();
      for (const part of parts) { const sample = typeperfSample(part); if (sample) note({kind: 'machine', ...sample}, env); }
    });
    const stop = () => { try { child.kill(); } catch { /* gone already */ } };
    process.once('exit', stop);
    return stop;
  }
  let last = procSample();
  const timer = setInterval(() => {
    const now = procSample();
    if (now && last) note({kind: 'machine', ...procRates(last, now)}, env);
    last = now;
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}

// One typeperf CSV row: `"12/07/2026 13:00:05.123","1234","5.000","30.1"`; null for its header
// and anything else.
export function typeperfSample(row, now = Date.now()) {
  const cells = [...row.matchAll(/"([^"]*)"/g)].map(match => match[1]);
  if (cells.length < 4 || !/^\d/.test(cells[0])) return null;
  const [free, faults, cpu] = cells.slice(1, 4).map(Number);
  if (![free, faults, cpu].every(Number.isFinite)) return null;
  return {at: now, free: Math.round(free), faults: Math.round(faults), cpu: Math.round(cpu)};
}

// /proc's counters now: {at, free (MB), majfault, busy, total}.
export function procSample(read = file => fs.readFileSync(file, 'utf8'), now = Date.now()) {
  try {
    const free = Number(read('/proc/meminfo').match(/^MemAvailable:\s+(\d+)/m)?.[1]) / 1024;
    const majfault = Number(read('/proc/vmstat').match(/^pgmajfault\s+(\d+)/m)?.[1]);
    const cpu = read('/proc/stat').match(/^cpu\s+(.+)$/m)?.[1].trim().split(/\s+/).map(Number) ?? [];
    const total = cpu.reduce((a, b) => a + b, 0), idle = (cpu[3] ?? 0) + (cpu[4] ?? 0);
    return {at: now, free, majfault, busy: total - idle, total};
  } catch { return null; }
}
export const procRates = (a, b) => ({
  at: b.at, free: Math.round(b.free),
  faults: Math.round((b.majfault - a.majfault) / Math.max(0.001, (b.at - a.at) / 1000)),
  cpu: Math.round(b.total > a.total ? (b.busy - a.busy) * 100 / (b.total - a.total) : 0),
});

// ---- the step ----

// The step starts measuring: a new file for its records (CI_MEASURE, which its children inherit),
// and the machine sampled. Returns the step's start time.
export function startMeasure(job, {env = process.env, dir = env.RUNNER_TEMP || os.tmpdir()} = {}) {
  const file = path.join(dir, `batch-cost-${process.pid}-${Date.now()}.jsonl`);
  fs.writeFileSync(file, '');
  env.CI_MEASURE = file;
  const start = Date.now();
  note({kind: 'step', job, start, platform: process.platform}, env);
  const stop = sampleMachine({env});
  return {start, stop};
}

export function readRecords(file) {
  const records = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* a line cut short as a process died */ }
  }
  return records;
}

// The step's phases from its spans: seconds each, and the rest of the step as other.
export function phaseTimes(records, start, end) {
  const out = {fetch: 0, compile: 0, link: 0, 'test run': 0, other: 0};
  for (const record of records.filter(r => r.kind === 'span')) out[record.phase] = (out[record.phase] ?? 0) + Math.max(0, record.end - record.start);
  const counted = Object.values(out).reduce((a, b) => a + b, 0);
  out.other += Math.max(0, end - start - counted);
  return Object.fromEntries(Object.entries(out).map(([phase, ms]) => [phase, Math.round(ms / 1000)]));
}

const slowest = (items, n = 10) => items.map(item => [item.name, Math.round((item.end - item.start) / 100) / 10]).sort((a, b) => b[1] - a[1]).slice(0, n);

const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null; };
// The machine's samples summed up, and a series of at most `points` (each the mean of its bucket).
export function machineSummary(samples, points = 60) {
  if (!samples.length) return null;
  const pick = key => samples.map(sample => sample[key]);
  const size = Math.ceil(samples.length / points), series = [];
  for (let i = 0; i < samples.length; i += size) {
    const bucket = samples.slice(i, i + size), mean = key => Math.round(bucket.reduce((a, s) => a + s[key], 0) / bucket.length);
    series.push([bucket[0].at, mean('free'), mean('faults'), mean('cpu')]);
  }
  return {samples: samples.length, freeMin: Math.min(...pick('free')), freeMedian: median(pick('free')), faultsMax: Math.max(...pick('faults')),
    faultsMedian: median(pick('faults')), cpuMean: Math.round(pick('cpu').reduce((a, b) => a + b, 0) / samples.length), cpuMax: Math.max(...pick('cpu')), series};
}

// ---- cost against what changed ----

// A unit folder's package: `debug/build/<package>/<hash>`.
export const unitPackage = unit => unit.match(/\/build\/([^/]+)\/[0-9a-f]{16}$/)?.[1] ?? null;

// Every unit the step's cargo runs used, from the units.mjs record lines it noted: unit ->
// {pkg, dir (the build folder), cwd (where cargo ran, which rustc's relative paths start from),
// built, own}.
export function usedUnits(records) {
  const units = new Map();
  for (const record of records.filter(r => r.kind === 'units')) {
    for (const line of record.lines) {
      const [unit, built, own] = line.split('\t');
      if (!unit || built === '-' || unit.startsWith('?/')) continue;
      const was = units.get(unit);
      units.set(unit, {pkg: unitPackage(unit), dir: record.buildDir, cwd: record.cwd ?? null, built: (was?.built ?? false) || built === '1', own: own === '1'});
    }
  }
  return units;
}

// The files a dep-info file names as its first rule's prerequisites (rustc's `<out>: <dep> <dep>`,
// a space in a path escaped as `\ `).
export function depInfoFiles(text) {
  const rule = text.split(/\r?\n/).find(line => line.trim() && !line.startsWith('#') && /:\s/.test(line));
  if (!rule) return [];
  const deps = rule.slice(rule.search(/:\s/) + 1);
  return deps.match(/(?:\\ |[^\s])+/g)?.map(file => file.replace(/\\ /g, ' ')) ?? [];
}

// A path as a key both a member's clone and a git checkout of it give: `<repository name>/<path in
// it>`, lowercased with forward slashes; null for a path in neither. clones: [repo, folder].
export function fileKey(file, clones) {
  const norm = file.replace(/\\/g, '/');
  const lower = norm.toLowerCase();
  for (const [repo, dir] of clones) {
    const base = dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (lower.startsWith(`${base}/`)) return `${repo.split('/').pop().toLowerCase()}/${lower.slice(base.length + 1)}`;
  }
  const checkout = norm.match(/\/git\/checkouts\/([^/]+)-[0-9a-f]{16}\/[0-9a-f]+\/(.+)$/i);
  return checkout ? `${checkout[1].toLowerCase()}/${checkout[2].toLowerCase()}` : null;
}

// What the step compiled against what the batch changed. changed: [{repo, files}] (the plan's
// world members with their touched files); clones: [repo, folder] of the member clones the step
// built from; graph: package name -> the names it depends on (the world's lock and each clone's
// own); moved: the third-party packages the batch's lock moved. depInfo(unit, dir): the files a
// unit's dep-info names. Returns null when the plan named no touched files.
export function costAgainstChange(units, {changed, clones = [], graph = new Map(), moved = [], depInfo = readDepInfo}) {
  if (!changed?.some(member => Array.isArray(member.files))) return null;
  const touched = new Set(changed.flatMap(member => (member.files || []).map(file => `${member.repo.split('/').pop().toLowerCase()}/${file.toLowerCase()}`)));
  const readers = new Set();
  for (const [unit, {pkg, dir, cwd}] of units) {
    if (!pkg || readers.has(pkg)) continue;
    if (depInfo(unit, dir, cwd).some(file => touched.has(fileKey(file, clones)))) readers.add(pkg);
  }
  // Every package depending, at any depth, on a reader.
  const up = new Map();
  for (const [pkg, deps] of graph) for (const dep of deps) { if (!up.has(dep)) up.set(dep, new Set()); up.get(dep).add(pkg); }
  const explained = new Set(readers), queue = [...readers];
  while (queue.length) for (const user of up.get(queue.pop()) || []) if (!explained.has(user)) { explained.add(user); queue.push(user); }
  const compiled = [...new Set([...units.values()].filter(unit => unit.built && unit.pkg).map(unit => unit.pkg))].sort();
  const third = new Set([...units.values()].filter(unit => unit.built && !unit.own && unit.pkg && !graphOurs(graph, unit.pkg)).map(unit => unit.pkg));
  const movedSet = new Set(moved);
  const gap = compiled.filter(pkg => !explained.has(pkg) && !movedSet.has(pkg));
  return {files: touched.size, members: changed.filter(member => Array.isArray(member.files)).map(member => ({repo: member.repo, from: member.from ?? null, total: member.filesTotal ?? member.files.length, files: member.files.slice(0, 20)})),
    readers: [...readers].sort(), dependents: compiled.filter(pkg => explained.has(pkg) && !readers.has(pkg)).length,
    compiled: compiled.length, thirdParty: third.size, gap};
}
const graphOurs = (graph, pkg) => graph.ours?.has(pkg) ?? false;

// The files a unit's dep-info names: `<build folder>/<unit>/out/*.d`. rustc writes a path package's
// files relative to where cargo ran it (`src\../README.md`), which cwd resolves.
export function readDepInfo(unit, dir, cwd = null) {
  if (!dir) return [];
  const out = path.join(dir, ...unit.split('/'), 'out');
  try {
    return fs.readdirSync(out).filter(name => name.endsWith('.d')).flatMap(name => depInfoFiles(fs.readFileSync(path.join(out, name), 'utf8')))
      .map(file => path.isAbsolute(file) || !cwd ? file : path.resolve(cwd, file));
  } catch { return []; }
}

// A dependency graph by package name from lock texts (lockPackages' form: {name, deps: [index]}),
// ours: the names of packages from our repositories.
export function lockGraph(lists) {
  const graph = new Map();
  graph.ours = new Set();
  for (const packages of lists) for (const pkg of packages) {
    if (!graph.has(pkg.name)) graph.set(pkg.name, new Set());
    for (const i of pkg.deps) graph.get(pkg.name).add(packages[i].name);
    if (pkg.repo || !pkg.source) graph.ours.add(pkg.name);
  }
  return graph;
}

// The step's report: its numbers with their times in the log, a BATCH_COST_V1 line, and the
// `batch-cost` output. cost: costAgainstChange's, or null.
export function measureReport(records, {job, start, end = Date.now(), cost = null}) {
  const units = usedUnits(records);
  const all = [...units.values()];
  return {
    v: 1, job, start, end,
    phases: phaseTimes(records, start, end),
    cargo: records.filter(r => r.kind === 'cargo').map(r => [r.command, r.start, r.end, r.status]),
    crates: {compiled: all.filter(u => u.built).length, used: all.length, depsCompiled: all.filter(u => u.built && !u.own).length, deps: all.filter(u => !u.own).length},
    units: slowest(records.filter(r => r.kind === 'unit')),
    tests: slowest(records.filter(r => r.kind === 'test')),
    testCount: records.filter(r => r.kind === 'test').length,
    machine: machineSummary(records.filter(r => r.kind === 'machine')),
    cost,
  };
}

const clock = ms => new Date(ms).toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: process.env.CI_LOCAL_ZONE || 'America/Los_Angeles'});
export function reportLines(r) {
  const lines = [`== where this step's time went (${clock(r.start)} to ${clock(r.end)}, ${elapsed(r.end - r.start)})`];
  lines.push(`  phases: ${Object.entries(r.phases).filter(([, s]) => s).map(([phase, s]) => `${phase} ${elapsed(s * 1000)}`).join(', ') || 'none'}`);
  for (const [command, s, e, status] of r.cargo) lines.push(`  ${clock(s)} to ${clock(e)}  cargo ${command} (${elapsed(e - s)}, exit ${status})`);
  lines.push(`  crates: compiled ${r.crates.compiled} of ${r.crates.used} (${r.crates.depsCompiled} of ${r.crates.deps} third-party or pinned)`);
  if (r.units.length) lines.push(`  slowest crates: ${r.units.map(([name, s]) => `${name} ${elapsed(s * 1000)}`).join(', ')}`);
  if (r.tests.length) lines.push(`  slowest of ${r.testCount} test executables: ${r.tests.map(([name, s]) => `${name} ${elapsed(s * 1000)}`).join(', ')}`);
  if (r.machine) lines.push(`  machine: free memory ${r.machine.freeMin} MB at least (median ${r.machine.freeMedian}), hard faults ${r.machine.faultsMax}/s at most (median ${r.machine.faultsMedian}), CPU ${r.machine.cpuMean}% on average (${r.machine.cpuMax}% at most), ${r.machine.samples} samples`);
  if (r.cost) {
    lines.push(`  against what changed: ${r.cost.files} files touched; ${r.cost.readers.length} crates read them (${r.cost.readers.join(', ') || 'none'}); ${r.cost.dependents} compiled crates depend on those; ${r.cost.compiled} compiled in all`);
    if (r.cost.gap.length) lines.push(`::warning title=Compiled more than the change touched::${r.cost.gap.length} crates compiled though none reads a touched file or depends on one that does: ${r.cost.gap.slice(0, 40).join(', ')}${r.cost.gap.length > 40 ? ', ...' : ''}`);
  }
  return lines;
}

export async function reportMeasure({job, start, stop, cost = async () => null, env = process.env, log = console.log}) {
  try {
    stop?.();
    const file = measureFile(env);
    if (!file) return null;
    const records = readRecords(file);
    let costed = null;
    try { costed = await cost(usedUnits(records)); } catch (error) { log(`Cost against the change couldn't be read: ${error.message}`); }
    const report = measureReport(records, {job, start, cost: costed});
    for (const line of reportLines(report)) log(line);
    const json = JSON.stringify(report);
    log(`BATCH_COST_V1 ${json}`);
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `batch-cost=${json}\n`);
    return report;
  } catch (error) { log(`Batch cost report failed: ${error.message}`); return null; }
}
