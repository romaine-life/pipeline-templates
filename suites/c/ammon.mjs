// Ammon, the C build engine (romaine-life/ammon, ORD-130; kb c-world-build), on a runner: its
// source at the commit pinned here, the toolchain it pins (kb c-world-compiler-clang,
// c-world-windows-abi-mingw), and Ammon built from that source with that toolchain's clang in one
// command, as its README builds it. Everything is kept on the runner (lib.mjs kept): the toolchain
// is fetched once per runner, Ammon is built once per commit, and Ammon's own step cache
// (AMMON_HOME/cache) stays warm between jobs, so no C job starts cold.
//
// The toolchain's pin lives in one place, Ammon's toolchain.pin, which Ammon takes into itself
// when it is compiled: this file reads the same file at the same commit, and installs the
// toolchain as Ammon does (AMMON_HOME/toolchain/<name>, its .ammon-sha256 naming the archive it
// came from). A new pin is a new Ammon commit here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {childEnvironment, hash, kept, run} from '../lib.mjs';
import {tar} from '../tools.mjs';
import {waitingFetch} from '../../actions/waiting-fetch.js';

// The Ammon every C job builds with: a commit of romaine-life/ammon. It moves in a commit here.
// 4364594 (romaine-life/ammon#21, on main's c74f7b8) builds outside code a component pins in
// its outside.pin (kb c-world-outside-code), unpacking only what the pin names, keeping a file
// under another name by `as`, its include folders also embed folders, a line given for one OS,
// a library's `link` and `uses`; or, with --outside <file>, from the world's list alone, each
// component naming its libraries in its uses file (ORD-154); names a sanitizer finding's file and
// line; builds a world (ammon pull, --components, --test-all, keys in --report, --stamp); the
// nightly's --lto thin and --fuzz (and Ammon's own fuzz target); a program's res/*.rc on Windows;
// generators with their component's include paths, and a used component's generated folder on
// its consumers' include path; libm in every link on Linux; the test harness, <ammon_test.h> on
// test programs' include path (ORD-160); a component's links file for the system libraries its
// code needs; a component's dll/<name>.c as <name>.dll on Windows; response files for long clang
// commands; a no-op build that reads no object or program to hash it (ORD-185); and one OS
// level for every compile, Windows 10 (-D_WIN32_WINNT=0x0A00 -DWIN32_LEAN_AND_MEAN=) and Linux's
// -D_DEFAULT_SOURCE=, with -D_GNU_SOURCE= for a component whose features file declares it
// (ORD-193, kb c-world-platforms); a library's world-owned config folder, which the world's
// list names (`<library> config <folder>`), first on that library's compiles (ORD-199) and last
// on its users', after every library's own headers, for a header they read too (ORD-523); a
// UTF-8 manifest in every Windows program and test it links (romaine-life/ammon#22); and a
// bounded cache: a hit marks its entry used, a build that takes the cache past its cap
// (AMMON_CACHE_CAP, runnerCacheCap below) removes the least recently used entries, never one
// another build is reading, and `ammon cache prune` (romaine-life/ammon#23, 7fd7931, ORD-411).
// b3ae7c1 (romaine-life/ammon#24) is the config folders on users' compiles. c7064d4
// (romaine-life/ammon#26, ORD-895) is a pin's `ship` files beside the program (the world's
// ConPTY pair, ONNX Runtime's DLL and the beat model, checked in a release by shipped.mjs), and a
// .nupkg unpacked as a zip. 9d24e6a (romaine-life/ammon#27) takes a zip's named folder on Linux,
// where unzip ends with 11 on the pattern of each member that matches nothing (ONNX Runtime's
// win-x64 zip, whose include folder every OS compiles against). 8263f93 (romaine-life/ammon#28,
// ORD-926) knows its own release: built with --stamp VERSION it is ammon-<tag>-<os>-x86_64, else a
// development build, and its report names which; it is the Ammon Ammon's first release is built
// with, so that release names itself.
export const ammonPin = {repository: 'romaine-life/ammon', commit: '8263f93c7b52869a9cf0f839f57dbe3bc3e183a6'};
const forgejo = 'https://forgejo.romaine.life';
const exe = process.platform === 'win32' ? '.exe' : '';

// The pin toolchain.pin gives a platform (win32 or linux): one line a field, `<os> <field>
// <value>`, with # comments, as Ammon takes it in by #embed (src/toolchain.c). Each field is
// required.
export function toolchainPin(text, platform = process.platform) {
  const os = platform === 'win32' ? 'windows' : 'linux', pin = {};
  for (const line of text.split(/\r?\n/)) {
    const words = line.trim().split(/\s+/);
    if (!line.trim() || line.trim().startsWith('#') || words[0] !== os) continue;
    if (words.length !== 3) throw new Error(`Ammon's toolchain.pin: a line is <os> <field> <value>, not: ${line.trim()}`);
    pin[words[1]] = words[2];
  }
  for (const field of ['name', 'archive', 'url', 'sha256', 'runtime']) if (!pin[field]) throw new Error(`Ammon's toolchain.pin has no ${os} ${field}`);
  if (!/^[0-9a-f]{64}$/.test(pin.sha256)) throw new Error(`Ammon's toolchain.pin has no SHA-256 for ${os}: ${pin.sha256}`);
  if (!pin.url.startsWith('https://artifacts.home.romaine.life/')) throw new Error(`Ammon's toolchain comes through Artifact Keeper, not ${pin.url}`);
  return pin;
}
// Ammon's source at the pinned commit, fetched once per runner into a folder of its own. The
// repository is private: the job's read token (actions/forgejo-token) reads it.
//
// Jobs on one runner fetch a new pin at once (ORD-911, ORD-895), so the copy is made under a fresh
// name and moved into its place by one rename, and nothing is ever removed from the place: its
// folder (`source`, under the commit's kept folder) is made only by that rename, so it is whole or
// absent. A job whose rename finds another's copy there uses that one and drops its own.
// fetchInto(folder, pin, token) fills an empty folder (a test's stand-in for the fetch).
export function ammonSource({pin = ammonPin, token = process.env.PRIVATE_GIT_TOKEN, fetchInto = gitFetchInto} = {}) {
  const dir = path.join(kept(`c/ammon-source/${pin.commit}`), 'source');
  const whole = () => fs.existsSync(path.join(dir, 'ammon.c'));
  if (whole()) return dir;
  const temp = fs.mkdtempSync(`${dir}.fetch-`);
  try {
    fetchInto(temp, pin, token);
    if (!fs.existsSync(path.join(temp, 'ammon.c'))) throw new Error(`${pin.repository} at ${pin.commit} has no ammon.c`);
    try { fs.renameSync(temp, dir); } catch (error) { if (!whole()) throw error; }
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
  return dir;
}
function gitFetchInto(folder, pin, token) {
  const auth = token ? ['-c', `http.extraHeader=Authorization: token ${token}`] : [];
  run('git', ['init', '-q', folder]);
  run('git', [...auth, '-C', folder, 'fetch', '-q', '--depth', '1', `${forgejo}/${pin.repository}.git`, pin.commit]);
  run('git', ['-C', folder, '-c', 'core.autocrlf=false', 'checkout', '-q', 'FETCH_HEAD']);
  fs.rmSync(path.join(folder, '.git'), {recursive: true, force: true});
}

// The pinned toolchain in AMMON_HOME, as `ammon toolchain` installs it: fetched through Artifact
// Keeper, checked by SHA-256, unpacked beside its place and moved in, so a half-unpacked folder is
// The pinned toolchain in AMMON_HOME, as `ammon toolchain` installs it: fetched through Artifact
// Keeper, checked by SHA-256, unpacked beside its place with its .ammon-sha256 marker written
// first, and moved in by one rename, so a folder without the marker never finished and jobs
// installing it at once leave one whole copy. Returns its folder.
export async function installToolchain(home, pin) {
  const folder = path.join(home, 'toolchain'), dir = path.join(folder, pin.name);
  const installed = at => fs.existsSync(path.join(at, 'bin', `clang${exe}`)) && fs.existsSync(path.join(at, '.ammon-sha256')) && fs.readFileSync(path.join(at, '.ammon-sha256'), 'utf8').trim() === pin.sha256;
  if (installed(dir)) return {dir, fetched: false};
  fs.mkdirSync(folder, {recursive: true});
  const response = await waitingFetch(pin.url, {redirect: 'error', timeout: 600000});
  if (!response.ok) throw new Error(`the toolchain's download: HTTP ${response.status} for ${pin.url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== pin.sha256) throw new Error(`${pin.url} has SHA-256 ${hash(bytes)}, not the pinned ${pin.sha256}`);
  const unpack = fs.mkdtempSync(path.join(folder, `${pin.name}.unpack-`));
  try {
    const archive = path.join(unpack, pin.archive), unpacked = path.join(unpack, pin.name);
    fs.writeFileSync(archive, bytes);
    run(tar, ['-xf', archive, '-C', unpack]);
    if (!fs.existsSync(path.join(unpacked, 'bin', `clang${exe}`))) throw new Error(`${pin.archive} holds no ${pin.name}/bin/clang${exe}`);
    fs.writeFileSync(path.join(unpacked, '.ammon-sha256'), pin.sha256);
    if (installed(dir)) return {dir, fetched: true};
    // A folder without its marker never finished installing.
    if (fs.existsSync(dir)) fs.rmSync(dir, {recursive: true, force: true});
    try { fs.renameSync(unpacked, dir); } catch (error) { if (!installed(dir)) throw error; }
  } finally { fs.rmSync(unpack, {recursive: true, force: true}); }
  return {dir, fetched: true};
}
// Ammon built from its source with the pinned clang, in the one command its README gives, kept
// per Ammon commit and toolchain. Returns its path.
export function buildAmmon(source, toolchain, pin = ammonPin) {
  const out = path.join(kept(`c/ammon/${pin.commit}/${path.basename(toolchain)}`), `ammon${exe}`);
  if (fs.existsSync(out)) return {ammon: out, built: false};
  const temp = `${out}.${process.pid}${exe}`;
  run(path.join(toolchain, 'bin', `clang${exe}`), ['-std=c23', '-Wall', '-Wextra', '-Werror', '-Wswitch-enum', '-pedantic-errors', '-O2', 'ammon.c', '-o', temp], {cwd: source});
  try { fs.renameSync(temp, out); } catch (error) { fs.rmSync(temp, {force: true}); if (!fs.existsSync(out)) throw error; }
  return {ammon: out, built: true};
}


// Ammon's --report: a JSON line a step ({"kind": compile, link, generate, test or pull, "label",
// "ms", "hit", "exit", and on later Ammons "key" and "component"), a line a component of a run
// over several ({"kind": "component", "name", "key", "uses"}: key covers its own units and those
// of every component it uses), and a last summary line ({"summary": true, "ok", "steps", "hits",
// "ran", "failed", "ms", "key_ms", and "program_inputs_key": the program's link inputs with the
// stamp unit left out}). Returns {steps: [{how: ran, hit or FAIL, ms, step, label}], components:
// [{name, key, uses}], summary}; a line cut short is dropped.
export function readReport(text) {
  const steps = [], components = [];
  let summary = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.summary) {
      summary = {ok: record.ok, steps: record.steps, hits: record.hits, ran: record.ran, failed: record.failed, ms: Math.round(record.ms), keyMs: record.key_ms};
      if (record.program_inputs_key) summary.programInputsKey = record.program_inputs_key;
    } else if (record.kind === 'component') components.push({name: record.name, key: record.key, uses: record.uses || []});
    else steps.push({how: record.hit ? 'hit' : record.exit === 0 ? 'ran' : 'FAIL', ms: record.ms, step: record.kind, label: record.label});
  }
  return {steps, components, summary};
}

// The cap on a runner's Ammon cache (romaine-life/ammon's README, "The cache's size"): a build
// that takes it past this removes the least recently used entries. One home serves every C
// repository's jobs on the runner and the nightly's, so it is twice the 10G Ammon gives a PC's
// home; without a cap the Linux runner's grew to 137 GB and filled its node (ORD-411,
// 2026-12-09). AMMON_CACHE_CAP on the runner overrides it.
export const runnerCacheCap = '20G';

// One Ammon run, its output passed through as it comes, and its report read: {status, steps,
// summary}.
export function runAmmon(ammon, args, {cwd = process.cwd(), env = {}} = {}) {
  const report = path.join(fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'ammon-report-')), 'report.jsonl');
  const capped = {AMMON_CACHE_CAP: process.env.AMMON_CACHE_CAP || runnerCacheCap, ...env};
  return new Promise((resolve, reject) => {
    const child = spawn(ammon, [...args, '--report', report], {cwd, env: childEnvironment(capped), stdio: 'inherit', windowsHide: true});
    child.on('error', reject);
    child.on('close', status => {
      let read = {steps: [], components: [], summary: null};
      try { read = readReport(fs.readFileSync(report, 'utf8')); } catch { /* no report: Ammon stopped before writing one */ }
      fs.rmSync(path.dirname(report), {recursive: true, force: true});
      resolve({status, ...read});
    });
  });
}
// The version line the job prints first: which Ammon and which toolchain.
export const describe = (pin, toolchain) => `Ammon ${pin.repository}@${pin.commit.slice(0, 12)}, toolchain ${toolchain.name} (sha256 ${toolchain.sha256.slice(0, 16)}...)`;

// Ammon ready to run on this runner: its source at the pin, the pinned toolchain, and Ammon
// built, each kept. phase(name, label, fn) times each (test.mjs's phase). Returns {ammon, home,
// toolchain}.
export async function setupAmmon({phase = (name, label, fn) => fn(), home = process.env.AMMON_HOME || kept('ammon'), log = console.log} = {}) {
  const source = await phase('fetch', 'Ammon source', () => ammonSource());
  const pin = toolchainPin(fs.readFileSync(path.join(source, 'toolchain.pin'), 'utf8'));
  log(describe(ammonPin, pin));
  const toolchain = await phase('fetch', 'toolchain', () => installToolchain(home, pin));
  log(toolchain.fetched ? `toolchain: fetched and unpacked into ${toolchain.dir}` : `toolchain: kept in ${toolchain.dir}`);
  const {ammon, built} = await phase('compile', 'Ammon', () => buildAmmon(source, toolchain.dir));
  log(built ? `Ammon: built ${ammon}` : `Ammon: kept ${ammon}`);
  return {ammon, home, toolchain};
}
