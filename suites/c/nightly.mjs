// The C world's nightly run (ORD-133, ORD-129 phase 2; kb c-world-verification, c-world-build,
// c-world-compiler-clang). .forgejo/workflows/c-nightly.yml runs it each night on Linux and on
// Windows over every repository carrying ci-c, at its main. Before the C world is born, that is
// the C components that have landed. At birth it is the whole world. A report job then posts
// one summary to OpenProject's standing work package (ORD-137) and files each new
// undefined-behaviour finding under it. Nothing here ships anything.
//
// Each night, a component at a time, it runs:
// 1. The everyday build: one unity per component, at -O2 (`--profile release`), with its tests
//    built the same way and run.
// 2. The sped-up build: the same with ThinLTO (`--lto thin`), the full tests on it, and the two
//    compared: build time and each test's time. A test that passes in the everyday build and
//    fails in the sped-up one is a suspected undefined behaviour that heavier optimisation
//    exposed.
// 3. The sped-up build's tests again under ASan and UBSan (LeakSanitizer too on Linux).
// 4. libFuzzer on every fuzz target (fuzz/*.c, built by `ammon --fuzz`), Linux only. Each
//    target's corpus is kept on the runner and grown, then minimised by -merge each night.
// 5. clang's static analyzer across translation units: an external definition map of every
//    file the component compiles, parsed on demand.
// 6. GCC 15 with -fanalyzer on every file, the second opinion (kb c-world-compiler-clang). It
//    ships nothing: a construct only clang accepts fails here the night it appears. It is GCC 15
//    and not 14 because Ammon's own code uses #embed.
//
// Ammon's caches are the C suite's (kept('ammon')), so a component that didn't change costs
// cache hits. A test that was a hit keeps the time it took when it last ran (kept per label),
// so the comparison holds on a quiet night.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {childEnvironment, buildJobs, hash, kept, output, run} from '../lib.mjs';
import {tool} from '../tools.mjs';
import {elapsed} from '../progress.mjs';
import {readSecret} from '../openbao.mjs';
import {waitingFetch} from '../../actions/waiting-fetch.js';
import {ammonPin, ammonSource, buildAmmon, describe, installToolchain, runAmmon, toolchainPin} from './ammon.mjs';
import {sanitizerEnv} from './test.mjs';
import {outsideFile, outsideList, worldComponent} from './list.mjs';

export const forgejo = 'https://forgejo.romaine.life';
export const openProject = 'https://openproject.home.romaine.life';
// The standing work package the nightly reports on (ORD-133's).
export const standing = 'ORD-137';
const exe = process.platform === 'win32' ? '.exe' : '';

// ---- What runs, and with what ------------------------------------------------------------

// The repositories the nightly covers: C_NIGHTLY_REPOS (owner/name, or owner/name@branch for a
// branch not yet landed, comma-separated) when a dispatch names them, else every repository
// carrying the topic ci-c, at its main.
export async function cComponents({token, only = process.env.C_NIGHTLY_REPOS, fetch = waitingFetch} = {}) {
  if (only?.trim()) return only.split(',').map(s => s.trim()).filter(Boolean).sort();
  const found = new Set();
  for (let page = 1; page < 50; page++) {
    const response = await fetch(`${forgejo}/api/v1/repos/search?q=ci-c&topic=true&limit=50&page=${page}`,
      {headers: token ? {Authorization: `token ${token}`} : {}, timeout: 30000});
    if (!response.ok) throw new Error(`the search for repositories carrying ci-c: HTTP ${response.status}`);
    const {data = []} = await response.json();
    for (const repo of data) if (!repo.archived && (!repo.topics || repo.topics.includes('ci-c'))) found.add(repo.full_name);
    if (data.length < 50) break;
  }
  return [...found].sort();
}

// The world's outside list (list.mjs outsideList) at its branch's head, written to file, for every
// world component's builds (`--outside`, ORD-154). Returns {file, sha}, or null when the root has
// no such branch or list yet.
export async function fetchOutside(file, {token, fetch = waitingFetch} = {}) {
  const api = `${forgejo}/api/v1/repos/${outsideList.repository}`, headers = token ? {Authorization: `token ${token}`} : {};
  const branch = await fetch(`${api}/branches/${encodeURIComponent(outsideList.branch)}`, {headers, timeout: 30000});
  if (branch.status === 404) return null;
  if (!branch.ok) throw new Error(`${outsideList.repository}'s ${outsideList.branch}: HTTP ${branch.status}`);
  const sha = (await branch.json())?.commit?.id;
  const list = await fetch(`${api}/raw/${outsideFile}?ref=${sha}`, {headers, timeout: 30000});
  if (list.status === 404) return null;
  if (!list.ok) throw new Error(`${outsideList.repository}'s ${outsideFile} at ${sha}: HTTP ${list.status}`);
  fs.writeFileSync(file, await list.text());
  return {file, sha};
}

// A repository's main (its default branch), or the branch a dispatch names (owner/name@branch),
// in dir, fetched shallow with the job's read token. Returns the commit.
export function fetchMain(spec, dir, token = process.env.PRIVATE_GIT_TOKEN) {
  const [repository, ref = 'HEAD'] = spec.split('@');
  fs.rmSync(dir, {recursive: true, force: true});
  const auth = token ? ['-c', `http.extraHeader=Authorization: token ${token}`] : [];
  run('git', ['init', '-q', dir]);
  run('git', [...auth, '-C', dir, 'fetch', '-q', '--depth', '1', `${forgejo}/${repository}.git`, ref]);
  run('git', ['-C', dir, '-c', 'core.autocrlf=false', 'checkout', '-q', 'FETCH_HEAD']);
  return spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).stdout.trim();
}

// What the pinned Ammon takes, read from the usage it prints for an argument it doesn't: the
// nightly's --lto and --fuzz came after the C suite's first pin, so a run on an older Ammon says
// what it skipped instead of failing.
export function ammonTakes(usage) {
  return {lto: /--lto\b/.test(usage), fuzz: /--fuzz\b/.test(usage)};
}
function probeAmmon(ammon) {
  const result = spawnSync(ammon, ['--c-nightly-probe'], {encoding: 'utf8', windowsHide: true});
  return ammonTakes(`${result.stdout}${result.stderr}`);
}

// ---- Small runners -----------------------------------------------------------------------

// One command, its output kept: {status, out, ms}.
export function exec(command, args, {cwd, env, timeout = 0, input} = {}) {
  return new Promise(resolve => {
    const start = Date.now();
    let out = '';
    const child = spawn(command, args, {cwd, env: childEnvironment(env), stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true});
    const timer = timeout ? setTimeout(() => child.kill(), timeout) : null;
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    if (input !== undefined) child.stdin.end(input);
    child.on('error', error => { if (timer) clearTimeout(timer); resolve({status: -1, out: `${out}${error.message}`, ms: Date.now() - start}); });
    child.on('close', status => { if (timer) clearTimeout(timer); resolve({status, out, ms: Date.now() - start}); });
  });
}
// fn over items, n at once, results in order.
export async function pool(items, n, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({length: Math.max(1, Math.min(n, items.length))}, async () => {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); }
  }));
  return results;
}

// ---- Reading what ran --------------------------------------------------------------------

// A step's label without its configuration ("ammon/test/x_test [test-release-lto]" is
// "ammon/test/x_test"), so the two builds' steps line up, and the configuration.
export function splitLabel(label) {
  const m = label.match(/^(.*?) \[([^\]]+)\]$/);
  return m ? {base: m[1], config: m[2]} : {base: label, config: ''};
}

// Each step's time: what it took this run when it ran, and when it was a cache hit, what it
// took when it last ran (times, "<kind> <label>" => ms, which this updates; a test's link and
// its run share a label).
export function stepTimes(steps, times) {
  return steps.map(step => {
    const key = `${step.step} ${step.label}`;
    if (step.how !== 'hit') times[key] = Math.round(step.ms);
    return {...step, ...splitLabel(step.label), ms: step.how === 'hit' ? (times[key] ?? null) : Math.round(step.ms)};
  });
}

// The everyday and sped-up builds side by side: build time (compiles and links, their own
// times added up), each test's time and result, and the tests that pass in one and fail in
// the other.
export function compareBuilds(everyday, sped) {
  const build = steps => steps.filter(s => s.step === 'compile' || s.step === 'link').reduce((sum, s) => sum + (s.ms ?? 0), 0);
  const tests = new Map();
  for (const [which, steps] of [['everyday', everyday], ['sped', sped]]) {
    for (const s of steps.filter(s => s.step === 'test')) {
      const row = tests.get(s.base) ?? {name: s.base};
      row[which] = {ms: s.ms, ok: s.how !== 'FAIL'};
      tests.set(s.base, row);
    }
  }
  const rows = [...tests.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {build: {everyday: build(everyday), sped: build(sped)}, tests: rows,
    divergent: rows.filter(r => r.everyday?.ok && r.sped && !r.sped.ok).map(r => r.name)};
}

// Sanitizer reports in a test's or a fuzz target's output: UBSan's runtime errors, ASan's,
// LeakSanitizer's and ThreadSanitizer's reports, each with where it happened (the first frame
// in the code under test, else the first frame) and its text.
export function sanitizerReports(text) {
  const lines = text.split(/\r?\n/), reports = [];
  const frame = line => line.match(/^\s*#\d+ 0x[0-9a-f]+ in (\S+) (\S+?):(\d+)(?::\d+)?\s*$/);
  const firstFrame = start => {
    let first = null;
    for (let i = start; i < Math.min(lines.length, start + 60); i++) {
      const m = frame(lines[i]);
      if (!m) continue;
      const where = {function: m[1], file: m[2].replaceAll('\\', '/'), line: Number(m[3])};
      if (!/compiler-rt|sanitizer_common|\/libc|libfuzzer|FuzzerLoop/i.test(where.file)) return where;
      first ??= where;
    }
    return first;
  };
  for (let i = 0; i < lines.length; i++) {
    const ub = lines[i].match(/^(.+?):(\d+):\d+: runtime error: (.+)$/);
    if (ub) {
      reports.push({tool: 'UBSan', kind: ub[3].replace(/0x[0-9a-f]+|\b\d+\b/g, 'N').slice(0, 120),
        where: {file: ub[1].replaceAll('\\', '/'), line: Number(ub[2]), function: firstFrame(i + 1)?.function ?? null},
        text: lines.slice(i, i + 40).join('\n')});
      continue;
    }
    const san = lines[i].match(/^==\d+==\s*(?:ERROR|WARNING): (AddressSanitizer|LeakSanitizer|ThreadSanitizer|MemorySanitizer): ?(.*)$/)
      ?? lines[i].match(/^WARNING: (ThreadSanitizer): (.*?)(?: \(pid=\d+\))?$/);
    if (san) {
      const kind = (san[2] || 'report').replace(/ on (unknown )?address 0x[0-9a-f]+.*$/, '').replace(/0x[0-9a-f]+|\b\d+\b/g, 'N').trim();
      reports.push({tool: san[1], kind, where: firstFrame(i + 1), text: lines.slice(i, i + 60).join('\n')});
    }
  }
  return reports;
}

// ---- The static analyzers ----------------------------------------------------------------

// A compile_commands entry's arguments without the compile's own output: no -c, -o, -MD/-MF/-MT
// or the source file, so an analyzer adds its own.
export function bareArgs(entry) {
  const args = entry.arguments.slice(1), kept = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-o' || a === '-MF' || a === '-MT') { i++; continue; }
    if (a === '-c' || a === '-MD' || a === '-MMD' || a === entry.file) continue;
    kept.push(a);
  }
  return kept;
}

// clang-extdef-mapping's lines ("<length>:<USR> <file>") from every file, as one map: a USR
// defined in more than one file (each test's main) is left out, since the analyzer can't choose.
export function definitionMap(outputs) {
  const seen = new Map();
  for (const text of outputs) {
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^(\d+:\S+) (.+)$/);
      if (!m) continue;
      const files = seen.get(m[1]) ?? new Set();
      files.add(m[2]);
      seen.set(m[1], files);
    }
  }
  return [...seen].filter(([, files]) => files.size === 1).map(([usr, files]) => `${usr} ${[...files][0]}`).sort().join('\n') + '\n';
}

// The on-demand invocation list the analyzer reads to parse another file: YAML, a file to its
// command.
export function invocationList(entries) {
  return entries.map(e => `${JSON.stringify(path.resolve(e.directory, e.file))}: [${[e.arguments[0], ...bareArgs(e), path.resolve(e.directory, e.file)].map(a => JSON.stringify(a)).join(', ')}]`).join('\n') + '\n';
}

// The results of a SARIF log: {tool, rule, message, file, line}.
export function sarifFindings(sarif, root) {
  const found = [];
  for (const run of sarif.runs ?? []) {
    for (const r of run.results ?? []) {
      const loc = r.locations?.[0]?.physicalLocation;
      const uri = decodeURIComponent((loc?.artifactLocation?.uri ?? '').replace(/^file:\/\//, '')).replaceAll('\\', '/').replace(/\/{2,}/g, '/').replace(/^\/(?=[A-Za-z]:)/, '');
      found.push({tool: 'clang analyzer', rule: r.ruleId ?? 'unknown', message: r.message?.text ?? '', file: relativeTo(uri, root), line: loc?.region?.startLine ?? null});
    }
  }
  return found;
}
function relativeTo(file, root) {
  const f = file.replaceAll('\\', '/'), r = root.replaceAll('\\', '/').replace(/\/$/, '');
  return f.toLowerCase().startsWith(`${r.toLowerCase()}/`) ? f.slice(r.length + 1) : f.replace(/^\/(?=[A-Za-z]:)/, '');
}

async function clangAnalyzer({entries, toolchain, root, work, jobs}) {
  const clang = path.join(toolchain, 'bin', `clang${exe}`), mapper = path.join(toolchain, 'bin', `clang-extdef-mapping${exe}`);
  const ctuDir = path.join(work, 'ctu');
  fs.rmSync(ctuDir, {recursive: true, force: true});
  fs.mkdirSync(ctuDir, {recursive: true});
  const ctu = fs.existsSync(mapper);
  let note = ctu ? 'across translation units' : `per file: the toolchain has no clang-extdef-mapping${exe}`;
  if (ctu) {
    const commandsDir = path.join(work, 'commands');
    fs.mkdirSync(commandsDir, {recursive: true});
    fs.writeFileSync(path.join(commandsDir, 'compile_commands.json'), JSON.stringify(entries));
    const maps = await pool(entries, jobs, e => exec(mapper, ['-p', commandsDir, path.resolve(e.directory, e.file)]));
    const failed = maps.filter(m => m.status !== 0);
    if (failed.length) note = `across translation units, with ${failed.length} file(s) left out of the definition map`;
    fs.writeFileSync(path.join(ctuDir, 'externalDefMap.txt'), definitionMap(maps.filter(m => m.status === 0).map(m => m.out)));
    fs.writeFileSync(path.join(ctuDir, 'invocations.yaml'), invocationList(entries));
  }
  const ctuConfig = ctu ? ['-Xclang', '-analyzer-config', '-Xclang',
    `experimental-enable-naive-ctu-analysis=true,ctu-dir=${ctuDir},ctu-index-name=externalDefMap.txt,ctu-invocation-list=${path.join(ctuDir, 'invocations.yaml')}`] : [];
  // A file whose cross-file run fails (clang's AST importer refuses some types it pulls in from
  // another file, such as an enum with an attribute, as an ODR mismatch) is analysed on its own,
  // and the note says how many.
  const analyse = async (e, i, config) => {
    const sarif = path.join(work, `analyze-${i}${config.length ? '' : '-alone'}.sarif`);
    fs.rmSync(sarif, {force: true});
    const args = [...bareArgs(e).filter(a => a !== '-Werror'), '--analyze', '--analyzer-output', 'sarif', ...config, path.resolve(e.directory, e.file), '-o', sarif];
    const r = await exec(clang, args, {cwd: e.directory});
    let findings = null;
    try { findings = sarifFindings(JSON.parse(fs.readFileSync(sarif, 'utf8')), root); } catch { /* no SARIF: the error is in r.out */ }
    return {file: relativeTo(path.resolve(e.directory, e.file), root), status: r.status, out: r.out, ms: r.ms, findings: findings ?? []};
  };
  const results = await pool(entries, jobs, async (e, i) => {
    const r = await analyse(e, i, ctuConfig);
    if (r.status === 0 || !ctu) return r;
    const alone = await analyse(e, i, []);
    return {...alone, alone: (r.out.match(/error: (.*)/)?.[1] ?? `exit ${r.status}`).slice(0, 200)};
  });
  const alone = results.filter(r => r.alone);
  if (alone.length) note += `; ${alone.length} file(s) analysed on their own, the cross-file import refused (${alone[0].alone})`;
  return {note, files: results.length, alone: alone.map(r => ({file: r.file, why: r.alone})),
    errors: results.filter(r => r.status !== 0).map(r => ({file: r.file, out: r.out.slice(0, 4000)})),
    findings: dedupe(results.flatMap(r => r.findings))};
}

// GCC's arguments for a clang compile_commands entry: the same standard, warnings, defines and
// include paths, without what is clang's own (CodeView, the sanitizers, its debug and coverage
// compilation folders, which change only debug information) and without -Werror, so
// a warning only GCC gives is a finding and a refusal is GCC failing to compile. -fanalyzer runs
// during compilation proper, so it stops at assembly (-S), into a work file.
//
// On Windows GCC checks printf formats as msvcrt's, which has no %z, though the world's C runtime
// is UCRT, which has it: every %zu would be a warning. Formats are checked by clang everywhere
// and by GCC on Linux, so GCC on Windows leaves them out.
export function gccArgs(entry, output, platform = process.platform) {
  const args = bareArgs(entry).filter(a => !/^-gcodeview$|^-fsanitize|^-fno-sanitize|^-Werror$|^--target=|^-fcolor-diagnostics$|^-f(?:debug|coverage)-compilation-dir=/.test(a));
  return [...args, ...(platform === 'win32' ? ['-Wno-format'] : []), '-fanalyzer', '-fdiagnostics-color=never', '-S', path.resolve(entry.directory, entry.file), '-o', output];
}
// GCC's diagnostics: {severity, option, message, file, line}.
export function gccDiagnostics(text, root) {
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(.+?):(\d+):(\d+): (warning|error|fatal error): (.*?)(?: \[(-W[^\]]+)\])?$/);
    if (m) found.push({severity: m[4] === 'warning' ? 'warning' : 'error', option: m[6] ?? null, message: m[5], file: relativeTo(m[1], root), line: Number(m[2])});
  }
  return found;
}
async function gccAnalyzer({entries, gcc, root, work, jobs}) {
  fs.mkdirSync(work, {recursive: true});
  const results = await pool(entries, jobs, async (e, i) => {
    const r = await exec(gcc, gccArgs(e, path.join(work, `gcc-${i}.s`)), {cwd: e.directory, timeout: 30 * 60 * 1000});
    return {file: relativeTo(path.resolve(e.directory, e.file), root), status: r.status, out: r.out, diagnostics: gccDiagnostics(r.out, root)};
  });
  return {files: results.length,
    // A refusal with no file:line error is the driver's (an option it doesn't know), said as such.
    refused: results.filter(r => r.status !== 0).map(r => {
      const errors = r.diagnostics.filter(d => d.severity === 'error');
      const driver = r.out.match(/^\S*gcc\S*: (?:fatal )?error: (.*)$/m)?.[1];
      return {file: r.file, errors: errors.length || !driver ? errors : [{severity: 'error', option: null, message: `GCC's driver: ${driver}`, file: r.file, line: null}], out: r.out.slice(0, 4000)};
    }),
    findings: dedupe(results.flatMap(r => r.diagnostics.filter(d => d.severity === 'warning')).map(d => ({tool: 'GCC', rule: d.option ?? 'warning', message: d.message, file: d.file, line: d.line})))};
}
// GCC's refusals grouped by their first error, so one cause shared by every file is one line.
export function refusalsByCause(refused) {
  const causes = new Map();
  for (const r of refused) {
    const why = r.errors[0]?.message ?? 'see the log';
    causes.set(why, [...(causes.get(why) ?? []), r.file]);
  }
  return causes;
}
function dedupe(findings) {
  const seen = new Map();
  for (const f of findings) seen.set(`${f.tool}|${f.rule}|${f.file}|${f.line}|${f.message}`, f);
  return [...seen.values()];
}

// ---- Fuzzing -----------------------------------------------------------------------------

// libFuzzer's final stats line by line: {execs, cov, ...}.
export function fuzzStats(text) {
  const stats = {};
  for (const m of text.matchAll(/^stat::(\w+):\s*(\d+)\s*$/gm)) stats[m[1]] = Number(m[2]);
  return stats;
}
const corpusSize = dir => fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;

// One target for its share of the night: new inputs into a fresh folder, then the kept corpus
// and the new inputs merged into a minimal corpus that replaces the kept one. A crash stops the
// target; its input is kept beside the corpus and its report returned.
async function fuzzTarget({binary, name, repository, root, seconds}) {
  const home = kept(`c/fuzz/${repository}/${name}`), corpus = path.join(home, 'corpus'), crashes = path.join(home, 'crashes');
  fs.mkdirSync(corpus, {recursive: true});
  fs.mkdirSync(crashes, {recursive: true});
  const fresh = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), `fuzz-${name}-`));
  const seeds = path.join(root, 'fuzz', name);
  const before = corpusSize(corpus);
  const env = sanitizerEnv();
  try {
    const r = await exec(binary, [`-max_total_time=${seconds}`, '-timeout=25', '-rss_limit_mb=2048', '-print_final_stats=1',
      `-artifact_prefix=${crashes}${path.sep}`, fresh, corpus, ...(fs.existsSync(seeds) ? [seeds] : [])], {cwd: root, env, timeout: (seconds + 300) * 1000});
    const merged = `${corpus}.next`;
    fs.rmSync(merged, {recursive: true, force: true});
    fs.mkdirSync(merged);
    const m = await exec(binary, ['-merge=1', '-timeout=25', '-rss_limit_mb=2048', merged, corpus, fresh], {cwd: root, env, timeout: 30 * 60 * 1000});
    if (m.status === 0) { fs.rmSync(corpus, {recursive: true, force: true}); fs.renameSync(merged, corpus); }
    else fs.rmSync(merged, {recursive: true, force: true});
    const crash = r.status !== 0 ? (r.out.match(/Test unit written to (\S+)/)?.[1] ?? null) : null;
    const reports = r.status !== 0 ? sanitizerReports(r.out) : [];
    let input = null;
    if (crash && fs.existsSync(crash) && fs.statSync(crash).size <= 4096) input = fs.readFileSync(crash).toString('base64');
    return {name, seconds, status: r.status, stats: fuzzStats(r.out), corpus: {before, after: corpusSize(corpus)}, merged: m.status === 0,
      crash: crash ? path.basename(crash) : null, input, reports, tail: r.status !== 0 ? r.out.split(/\r?\n/).slice(-80).join('\n') : ''};
  } finally { fs.rmSync(fresh, {recursive: true, force: true}); }
}

// ---- One component -----------------------------------------------------------------------

// A failed test's log, as Ammon writes it: out/<configuration>/logs/<test>.log.
const testLog = (root, step) => path.join(root, 'out', step.config, 'logs', `${path.basename(step.base)}.log`);
const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

// What the analyzers' results depend on: the component's commit, Ammon, the toolchain, GCC and
// this script itself.
const self = fs.readFileSync(fileURLToPath(import.meta.url));
export const analysisKey = parts => hash(JSON.stringify({...parts, script: hash(self)}));

async function component({repository: spec, ammon, takes, toolchain, gcc, gccVersion, work, jobs, fuzzSeconds, linux, outside}) {
  const repository = spec.split('@')[0], name = repository.split('/').pop(), root = path.join(work, name);
  const result = {repository, ref: spec.split('@')[1] ?? null, platform: process.platform, phases: {}, failures: [], findings: [], skipped: []};
  const timed = async (phase, fn) => { const at = Date.now(); try { return await fn(); } finally { result.phases[phase] = Date.now() - at; } };
  result.commit = await timed('fetch', () => fetchMain(spec, root));
  console.log(`\n=== ${repository} at ${result.commit.slice(0, 12)}`);
  const timesFile = path.join(kept(`c/nightly/${process.platform}`), `${name}.times.json`);
  let times = {};
  try { times = JSON.parse(fs.readFileSync(timesFile, 'utf8')); } catch { /* first night */ }
  const env = {AMMON_HOME: process.env.AMMON_HOME || kept('ammon'), ...sanitizerEnv()};
  // A world component's libraries come from the world's outside list alone.
  const withOutside = outside && worldComponent(repository) ? ['--outside', outside.file] : [];
  const common = ['.', '--name', name, ...withOutside, '-j', String(jobs)];
  const ammonRun = async (label, args) => {
    console.log(`\n== ${repository}: ${label}: ammon ${args.join(' ')}`);
    const r = await runAmmon(ammon, args, {cwd: root, env});
    if (r.status !== 0) result.failures.push(`${label}: Ammon exited ${r.status}`);
    return {...r, steps: stepTimes(r.steps, times)};
  };
  const failedTests = steps => steps.filter(s => s.step === 'test' && s.how === 'FAIL');
  const sanitizerFindings = (label, steps) => {
    for (const s of failedTests(steps)) {
      for (const report of sanitizerReports(readText(testLog(root, s)))) {
        result.findings.push({source: label, test: s.base, ...report, where: report.where && {...report.where, file: relativeTo(report.where.file, root)}});
      }
    }
  };

  const everyday = await timed('everyday build and tests', () => ammonRun('everyday build (unity per component, -O2)', [...common, '--profile', 'release', '--sanitize', 'none']));
  let entries = [];
  try { entries = JSON.parse(fs.readFileSync(path.join(root, 'out', 'compile_commands.json'), 'utf8')); } catch { result.failures.push('Ammon wrote no out/compile_commands.json'); }
  result.everyday = {summary: everyday.summary, failed: failedTests(everyday.steps).map(s => s.base)};
  sanitizerFindings('everyday build', everyday.steps);
  // A repository carrying ci-c whose main holds no C yet (its first port not landed) builds
  // nothing, and the summary says so rather than reading as a pass.
  if (everyday.status === 0 && !everyday.summary?.steps) {
    result.skipped.push('everything: this commit has no src/*.c or test/*.c, so there is nothing to build yet');
    return result;
  }

  if (takes.lto) {
    const sped = await timed('sped-up build and tests', () => ammonRun('sped-up build (ThinLTO, -O2)', [...common, '--profile', 'release', '--sanitize', 'none', '--lto', 'thin']));
    result.compare = compareBuilds(everyday.steps, sped.steps);
    for (const test of result.compare.divergent) {
      const step = sped.steps.find(s => s.step === 'test' && s.base === test);
      result.findings.push({source: 'sped-up build', test, tool: 'optimisation', kind: 'passes in the everyday build, fails in the sped-up one',
        where: {file: test, line: null, function: null}, text: step ? readText(testLog(root, step)).slice(-6000) : ''});
    }
    const sanitized = await timed('sped-up tests under sanitizers', () => ammonRun(`sped-up build's tests under ASan${linux ? ', LSan' : ''} and UBSan`,
      [...common, '--profile', 'release', '--sanitize', 'address', '--lto', 'thin']));
    result.sanitized = {summary: sanitized.summary, failed: failedTests(sanitized.steps).map(s => s.base)};
    sanitizerFindings('sped-up build under sanitizers', sanitized.steps);
  } else result.skipped.push(`the sped-up build: Ammon ${ammonPin.commit.slice(0, 12)} has no --lto yet`);

  // Ammon's --fuzz is Linux only (clang has no libFuzzer for the MinGW target) and refuses a
  // component with no fuzz/*.c, so a component without targets is said to have none.
  const fuzzSources = fs.existsSync(path.join(root, 'fuzz')) ? fs.readdirSync(path.join(root, 'fuzz')).filter(f => f.endsWith('.c')) : [];
  if (linux && takes.fuzz && !fuzzSources.length) result.skipped.push('fuzzing: no fuzz/*.c (every counter-zone parser wants a target, kb c-world-zones-and-rules)');
  else if (linux && takes.fuzz) {
    await timed('fuzzing', async () => {
      const built = await ammonRun('fuzz targets', ['.', '--name', name, ...withOutside, '--fuzz', '-j', String(jobs)]);
      const bin = path.join(root, 'out', 'fuzz', 'bin');
      const targets = fuzzSources.map(f => f.slice(0, -2)).filter(t => fs.existsSync(path.join(bin, t))).sort();
      if (built.status !== 0) return;
      const parallel = Math.min(4, targets.length);
      const seconds = targets.length ? Math.max(60, Math.floor(fuzzSeconds * parallel / targets.length)) : 0;
      result.fuzz = await pool(targets, parallel, target => fuzzTarget({binary: path.join(bin, target), name: target.replace(/\.exe$/, ''), repository, root, seconds}));
      for (const f of result.fuzz.filter(f => f.status !== 0)) {
        const reports = f.reports.length ? f.reports : [{tool: 'libFuzzer', kind: 'crash with no sanitizer report', where: null, text: f.tail}];
        for (const report of reports) {
          result.findings.push({source: `fuzz target ${f.name}`, test: f.name, ...report, where: report.where && {...report.where, file: relativeTo(report.where.file, root)},
            input: f.input, crash: f.crash, text: `${report.text}\n\n${f.tail}`.slice(0, 12000)});
        }
        if (!f.reports.length) result.failures.push(`fuzz target ${f.name} exited ${f.status}`);
      }
    });
  } else if (linux) result.skipped.push(`fuzzing: Ammon ${ammonPin.commit.slice(0, 12)} has no --fuzz yet`);

  if (entries.length) {
    // The analyzers rerun only when what they read changed: the commit, Ammon, the toolchain,
    // GCC or this script. Otherwise the last night's results stand (kb ci-suite-rules: no
    // scheduled re-runs of unchanged code).
    const analysisFile = path.join(kept(`c/nightly/${process.platform}`), `${name}.analysis.json`);
    const key = analysisKey({commit: result.commit, ammon: ammonPin.commit, toolchain: path.basename(toolchain), gcc: gccVersion, ...(withOutside.length ? {outside: outside.sha} : {})});
    let last = null;
    try { last = JSON.parse(fs.readFileSync(analysisFile, 'utf8')); } catch { /* first night */ }
    if (last?.key === key) {
      Object.assign(result, {analyzer: last.analyzer, gcc: last.gcc, analysisFrom: last.date});
      console.log(`${repository}: nothing the analyzers read changed since ${last.date}; their results stand`);
    } else {
      result.analyzer = await timed('clang analyzer', () => clangAnalyzer({entries, toolchain, root, work: path.join(work, `${name}-analyze`), jobs}));
      result.gcc = await timed('GCC -fanalyzer', () => gccAnalyzer({entries, gcc, root, work: path.join(work, `${name}-gcc`), jobs}));
      fs.writeFileSync(analysisFile, JSON.stringify({key, date: new Date().toISOString().slice(0, 10), analyzer: result.analyzer, gcc: result.gcc}));
    }
    for (const e of result.analyzer.errors) result.failures.push(`clang's analyzer failed on ${e.file}`);
    for (const [why, files] of refusalsByCause(result.gcc.refused)) {
      const which = files.length === 1 ? files[0] : files.length + ' files (' + files.slice(0, 3).join(', ') + (files.length > 3 ? ', ...' : '') + ')';
      result.failures.push(`GCC 15 can't compile ${which}: ${why}`);
    }
  }
  fs.writeFileSync(timesFile, JSON.stringify(times));
  return result;
}

// ---- The platform job --------------------------------------------------------------------

// What a platform job hands the report job: its results as gzip and base64 on one output line.
export const pack = value => zlib.gzipSync(JSON.stringify(value)).toString('base64');
export const unpack = text => text ? JSON.parse(zlib.gunzipSync(Buffer.from(text, 'base64')).toString('utf8')) : null;

async function platformRun() {
  const linux = process.platform === 'linux', started = Date.now();
  const out = {platform: process.platform, started, components: [], failures: [], skipped: []};
  try {
    const home = process.env.AMMON_HOME || kept('ammon');
    const source = await ammonSource();
    const pin = toolchainPin(fs.readFileSync(path.join(source, 'toolchain.pin'), 'utf8'));
    const toolchain = (await installToolchain(home, pin)).dir;
    const {ammon} = buildAmmon(source, toolchain);
    const gcc = await tool('gcc');
    const takes = probeAmmon(ammon);
    out.ammon = describe(ammonPin, pin);
    out.gcc = spawnSync(gcc, ['--version'], {encoding: 'utf8'}).stdout.split(/\r?\n/)[0];
    console.log(`${out.ammon}; ${out.gcc}; Ammon takes --lto: ${takes.lto}, --fuzz: ${takes.fuzz}`);
    const repositories = await cComponents({token: process.env.PRIVATE_GIT_TOKEN});
    console.log(`C components: ${repositories.join(', ') || 'none'}`);
    const work = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'c-nightly-'));
    const outside = repositories.some(worldComponent) ? await fetchOutside(path.join(work, 'outside.pin'), {token: process.env.PRIVATE_GIT_TOKEN}) : null;
    if (outside) console.log(`the world's outside list: ${outsideList.repository}'s ${outsideFile} at ${outsideList.branch} (${outside.sha.slice(0, 12)})`);
    else if (repositories.some(worldComponent)) console.log(`the world's outside list: ${outsideList.repository} has no ${outsideFile} on ${outsideList.branch}, so world components build without --outside`);
    const jobs = Number(buildJobs());
    const fuzzSeconds = Number(process.env.C_NIGHTLY_FUZZ_SECONDS || 1800);
    for (const repository of repositories) {
      try { out.components.push(await component({repository, ammon, takes, toolchain, gcc, gccVersion: out.gcc, work, jobs, fuzzSeconds, linux, outside})); }
      catch (error) { out.failures.push(`${repository}: ${error.message}`); console.error(error.stack); }
    }
  } catch (error) {
    out.failures.push(error.message);
    console.error(error.stack);
  }
  out.ended = Date.now();
  const lines = nightLines({[out.platform]: out});
  console.log(`\n${lines.join('\n')}`);
  output('result', pack(out));
}

// ---- The night's summary -----------------------------------------------------------------

const platformName = p => ({linux: 'Linux', win32: 'Windows'})[p] ?? p;
const ms = n => n === null || n === undefined ? '-' : elapsed(n);
const pct = (a, b) => a && b ? `${b < a ? '' : '+'}${Math.round((b - a) / a * 100)}%` : '';

// The finding's signature: what it is and where, without line numbers or addresses, so it
// stays the same while the code around it moves.
export function signature(repository, f) {
  return hash([repository, f.tool, f.rule ?? f.kind, f.where?.file ?? f.file ?? '', f.where?.function ?? '', f.message ?? ''].join('|')).slice(0, 12);
}

// Every finding of the night, each once: sanitizer and fuzz reports, sped-up divergences, and
// the analyzers' warnings.
export function nightFindings(results) {
  const all = new Map();
  for (const out of Object.values(results).filter(Boolean)) {
    for (const c of out.components) {
      const add = (f, title) => {
        const sig = signature(c.repository, f);
        const seen = all.get(sig);
        if (seen) { seen.platforms.add(platformName(out.platform)); return; }
        all.set(sig, {sig, repository: c.repository, commit: c.commit, title, finding: f, platforms: new Set([platformName(out.platform)])});
      };
      for (const f of c.findings) add(f, `${f.tool}: ${f.kind} (${f.where?.file ?? f.test}${opt(f.where?.line, ':' + f.where?.line)})`);
      for (const f of c.analyzer?.findings ?? []) add(f, `clang analyzer ${f.rule}: ${f.message} (${f.file}:${f.line})`);
      for (const f of c.gcc?.findings ?? []) add(f, `GCC ${f.rule}: ${f.message} (${f.file}:${f.line})`);
    }
  }
  return [...all.values()].map(f => ({...f, platforms: [...f.platforms].sort()}));
}

// text when cond holds, else nothing.
const opt = (cond, text) => cond ? text : '';

// The night's summary, as markdown lines.
export function nightLines(results, {filed = new Map(), date = new Date()} = {}) {
  const lines = [`**The C world's nightly, ${date.toISOString().slice(0, 10)}**`, ''];
  for (const out of Object.values(results).filter(Boolean)) {
    lines.push(`### ${platformName(out.platform)} (${ms(out.ended - out.started)})`);
    if (out.ammon) lines.push(`${out.ammon}; ${out.gcc}`);
    for (const f of out.failures) lines.push(`- **Failed:** ${f}`);
    if (!out.components.length && !out.failures.length) lines.push('- No C component carries ci-c yet.');
    for (const c of out.components) {
      lines.push('', `**${c.repository}**${opt(c.ref, ' (' + c.ref + ')')} at ${c.commit?.slice(0, 12)}: ${Object.entries(c.phases).map(([p, t]) => p + ' ' + ms(t)).join(', ')}`);
      for (const f of c.failures) lines.push(`- **Failed:** ${f}`);
      for (const s of c.skipped) lines.push(`- Not run: ${s}`);
      if (c.everyday?.failed.length) lines.push(`- Everyday build's failing tests: ${c.everyday.failed.join(', ')}`);
      if (c.compare) {
        const b = c.compare.build;
        lines.push(`- Build time, compiles and links added up: everyday ${ms(b.everyday)}, sped-up ${ms(b.sped)} ${pct(b.everyday, b.sped)}`);
        const tests = c.compare.tests.map(t => `${path.basename(t.name)} ${ms(t.everyday?.ms)} → ${ms(t.sped?.ms)} ${pct(t.everyday?.ms, t.sped?.ms)}${t.sped && !t.sped.ok ? ' **FAILED**' : ''}`);
        if (tests.length) lines.push(`- Tests, everyday → sped-up: ${tests.join('; ')}`);
        if (c.compare.divergent.length) lines.push(`- **Pass everyday, fail sped-up:** ${c.compare.divergent.join(', ')}`);
      }
      if (c.sanitized) lines.push(`- Sped-up tests under sanitizers: ${c.sanitized.failed.length ? '**failed:** ' + c.sanitized.failed.join(', ') : 'all passed'}`);
      for (const f of c.fuzz ?? []) {
        lines.push(`- Fuzz ${f.name}: ${f.seconds}s, ${f.stats.number_of_executed_units ?? '?'} runs, corpus ${f.corpus.before} → ${f.corpus.after}${f.merged ? '' : ' (merge failed; kept unmerged)'}${opt(f.status, ' **crashed** (' + (f.crash ?? 'exit ' + f.status) + ')')}`);
      }
      if (c.analysisFrom) lines.push(`- Analyzers: nothing they read changed since ${c.analysisFrom}; those results stand`);
      if (c.analyzer) lines.push(`- clang analyzer (${c.analyzer.note}): ${c.analyzer.files} files, ${c.analyzer.findings.length} findings${opt(c.analyzer.errors.length, ', ' + c.analyzer.errors.length + ' failed')}`);
      if (c.gcc) lines.push(`- GCC -fanalyzer: ${c.gcc.files} files, ${c.gcc.findings.length} warnings${opt(c.gcc.refused.length, ', **refused ' + c.gcc.refused.length + '**: ' + c.gcc.refused.map(r => r.file).join(', '))}`);
    }
    lines.push('');
  }
  const findings = nightFindings(results);
  lines.push(`### Findings (${findings.length})`);
  if (!findings.length) lines.push('None.');
  for (const f of findings) lines.push(`- ${filed.get(f.sig) ?? '[' + f.sig + ']'} ${f.repository}: ${f.title} (${f.platforms.join(', ')})`);
  return lines;
}

// A finding's work package: what was found, where, the reproducer and the report, for a window
// to write up with its cause and fix.
export function findingBody(f) {
  const x = f.finding;
  const lines = [`Found by the C world's nightly (ORD-133, reported on ${standing}) in ${f.repository} at ${f.commit}, on ${f.platforms.join(' and ')}.`, '',
    `- **What:** ${x.tool}: ${x.kind ?? x.rule}${opt(x.message, ': ' + x.message)}`,
    `- **Where:** ${x.where?.file ?? x.file ?? x.test}${opt(x.where?.line ?? x.line, ':' + (x.where?.line ?? x.line))}${opt(x.where?.function, ' in ' + x.where?.function)}`];
  if (x.source) lines.push(`- **Run:** ${x.source}${opt(x.test, ', ' + x.test)}`);
  if (x.input) lines.push(`- **Reproducer** (${x.crash}, base64): \`${x.input}\``);
  else if (x.crash) lines.push(`- **Reproducer:** ${x.crash}, kept on the Linux runner beside the target's corpus (kept c/fuzz/${f.repository}/${x.test}/crashes)`);
  if (/analyzer|GCC/.test(x.tool)) lines.push('- **Static:** an analyzer\'s finding; it may be a false positive. Say so when it is, and why.');
  if (x.text) lines.push('', '```', x.text.slice(0, 12000), '```');
  lines.push('', '**Next:** write up the cause and the fix for Nelson (kb c-world-verification). If a layer should have caught this earlier, add a rule or a fuzz target.', '', `Signature: ${f.sig}`);
  return lines.join('\n');
}

// ---- OpenProject -------------------------------------------------------------------------

// The nightly's own OpenProject client (nelsong6/openbao role c-nightly, BAO-17), traded for an
// access token. Null when the role or the client isn't there yet: the summary stays in the log.
export async function openProjectToken({read = readSecret, fetch = waitingFetch} = {}) {
  let client;
  try { client = await read('c-nightly', 'ci/pipeline-templates/openproject'); }
  catch (error) { console.log(`::warning title=No OpenProject sign-in::${error.message}; the summary stays in this log (BAO-17)`); return null; }
  const response = await fetch(`${openProject}/oauth/token`, {method: 'POST', timeout: 30000,
    headers: {'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(client.client_id + ':' + client.client_secret).toString('base64')},
    body: 'grant_type=client_credentials&scope=api_v3'});
  if (!response.ok) throw new Error(`OpenProject's token: HTTP ${response.status}`);
  return (await response.json()).access_token;
}
async function api(token, method, route, body, fetch = waitingFetch) {
  const response = await fetch(`${openProject}/api/v3${route}`, {method, timeout: 30000,
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'}, body: body && JSON.stringify(body)});
  if (!response.ok) throw new Error(`OpenProject ${method} ${route}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
  return response.status === 204 ? null : response.json();
}
// The findings already filed under the standing work package, by signature in their subject.
export function filedSignatures(elements) {
  const filed = new Map();
  for (const wp of elements) {
    const m = (wp.subject ?? '').match(/\[c-nightly ([0-9a-f]{12})\]/);
    if (m) filed.set(m[1], wp.displayId ?? `#${wp.id}`);
  }
  return filed;
}

async function reportRun() {
  const results = {linux: unpack(process.env.LINUX_RESULT), win32: unpack(process.env.WINDOWS_RESULT)};
  const missing = [['Linux', 'LINUX'], ['Windows', 'WINDOWS']].filter(([, k]) => !process.env[k + '_RESULT']).map(([n, k]) => `${n} (its job ${process.env[k + '_STATUS'] || 'gave no result'})`);
  const findings = nightFindings(results);
  const token = await openProjectToken();
  const filed = new Map();
  let fresh = [], parent = null;
  if (token) {
    parent = await api(token, 'GET', `/work_packages/${standing}`);
    const children = await api(token, 'GET', `/work_packages?pageSize=1000&filters=${encodeURIComponent(JSON.stringify([{parent: {operator: '=', values: [String(parent.id)]}}]))}`);
    for (const [sig, id] of filedSignatures(children._embedded?.elements ?? [])) filed.set(sig, id);
    fresh = findings.filter(f => !filed.has(f.sig));
    for (const f of fresh) {
      const wp = await api(token, 'POST', `/projects/${parent._links.project.href.split('/').pop()}/work_packages`, {
        subject: `[c-nightly ${f.sig}] ${f.title}`.slice(0, 250), description: {format: 'markdown', raw: findingBody(f)},
        _links: {parent: {href: `/api/v3/work_packages/${parent.id}`}}});
      filed.set(f.sig, wp.displayId ?? `#${wp.id}`);
    }
  }
  const lines = nightLines(results, {filed});
  if (missing.length) lines.splice(2, 0, `**No result from:** ${missing.join(', ')}`, '');
  if (fresh.length) lines.push('', `New tonight: ${fresh.map(f => filed.get(f.sig)).join(', ')}`);
  lines.push('', `Run: ${process.env.GITHUB_SERVER_URL || forgejo}/${process.env.GITHUB_REPOSITORY || 'romaine-life/pipeline-templates'}/actions/runs/${process.env.GITHUB_RUN_NUMBER || ''}`);
  const text = lines.join('\n');
  console.log(text);
  if (token) await api(token, 'POST', `/work_packages/${parent.id}/activities`, {comment: {raw: text}});
  const failed = missing.length || Object.values(results).some(r => r && (r.failures.length || r.components.some(c => c.failures.length)));
  if (failed || fresh.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'report') await reportRun();
  else await platformRun();
}
