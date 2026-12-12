// Ammon, the C build engine (romaine-life/ammon, ORD-130; kb c-world-build), on a runner: the
// released Ammon the world pins, and the toolchain that Ammon pins (kb c-world-compiler-clang,
// c-world-windows-abi-mingw). Everything is kept on the runner: each pinned Ammon is fetched once
// per runner (lib.mjs kept), and the toolchain and Ammon's own step cache stay warm in Ammon's
// home, so no C job starts cold.
//
// Ammon's home (romaine-life/ammon's README, Using it; kb one-ammon-home-per-pc-no-junctions):
// from v0.1.9 it is the machine's one home, the folder named in %ProgramData%\ammon\home on a
// home PC (home-sync writes it) or /etc/ammon/home on the cluster runner (its sidecar writes it).
// Ammon reads it itself and keeps its cache under its own cap, so a job sets no AMMON_HOME, no cap
// and no prune of its own. An older Ammon (a pin from before v0.1.9) still gets a home of the
// runner's own in AMMON_HOME, uncapped and pruned after each build (tendHome), as before.
//
// Which Ammon (ORD-926; romaine-life/ammon's README, "Which Ammon"): one pin, ix/ix's
// release/ammon.pin, read as the outside list is (list.mjs ammonFile, outsideList), names a
// released Ammon for each OS: a zip in Artifact Keeper and its SHA-256. A checkout that holds its
// own release/ammon.pin (the world's root) builds with the Ammon it pins, as Ammon's own guard
// requires; every other checkout builds with the root's. Nothing here builds Ammon from source,
// and the suite carries no Ammon version of its own: a new Ammon is a new pin in ix/ix.
//
// The toolchain's pin lives in one place, Ammon's toolchain.pin, which Ammon takes into itself
// when it is compiled and prints (`ammon toolchain --pin`): this file installs it as Ammon does
// (AMMON_HOME/toolchain/<name>, its .ammon-sha256 naming the archive it came from).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {unzipSync} from 'fflate';
import {childEnvironment, hash, kept, request, run} from '../lib.mjs';
import {tar} from '../tools.mjs';
import {waitingFetch} from '../../actions/waiting-fetch.js';
import {ammonFile, outsideList} from './list.mjs';
import {jobToken} from '../forgejo-token.mjs';
import {bao, call as baoCall} from '../openbao.mjs';

const forgejo = 'https://forgejo.romaine.life';
const exe = process.platform === 'win32' ? '.exe' : '';
const osName = platform => platform === 'win32' ? 'windows' : 'linux';

// A pin in Ammon's format for a platform (win32 or linux): one line a field, `<os> <field>
// <value>`, with # comments, each of fields required, the SHA-256 64 hex digits and the url
// through Artifact Keeper. what names the file in a refusal. A field named in repeated may
// appear more than once, and is a list.
function readPin(text, platform, fields, what, repeated = []) {
  const os = osName(platform), pin = Object.fromEntries(repeated.map(field => [field, []]));
  for (const line of String(text).split(/\r?\n/)) {
    const words = line.trim().split(/\s+/);
    if (!line.trim() || line.trim().startsWith('#') || words[0] !== os) continue;
    if (words.length !== 3) throw new Error(`${what}: a line is <os> <field> <value>, not: ${line.trim()}`);
    if (repeated.includes(words[1])) pin[words[1]].push(words[2]);
    else pin[words[1]] = words[2];
  }
  for (const field of fields) if (!pin[field]) throw new Error(`${what} has no ${os} ${field}`);
  checkArchive(pin, what, os);
  return pin;
}
function checkArchive(piece, what, os) {
  if (!/^[0-9a-f]{64}$/.test(piece.sha256)) throw new Error(`${what} has no SHA-256 for ${os}: ${piece.sha256}`);
  if (!piece.url.startsWith('https://artifacts.home.romaine.life/')) throw new Error(`${what}: its archive comes through Artifact Keeper, not ${piece.url}`);
}
// The toolchain's pin, toolchain.pin as Ammon takes it in by #embed (src/toolchain.c). Where the
// toolchain's archive has no libclang (Windows, from Ammon v0.1.9), a second piece brings it:
// libclang-name, -archive, -url and -sha256, and the members of its archive to unpack
// (libclang-member, repeated). It is returned as pin.libclang = {name, archive, url, sha256,
// members}, or null.
export function toolchainPin(text, platform = process.platform) {
  const what = "Ammon's toolchain.pin", os = osName(platform), fields = ['name', 'archive', 'url', 'sha256'];
  const pin = readPin(text, platform, [...fields, 'runtime'], what, ['libclang-member']);
  const members = pin['libclang-member'];
  delete pin['libclang-member'];
  pin.libclang = null;
  if (members.length > 0 || fields.some(field => pin[`libclang-${field}`])) {
    for (const field of fields) if (!pin[`libclang-${field}`]) throw new Error(`${what}'s ${os} libclang has no libclang-${field}`);
    if (members.length === 0) throw new Error(`${what}'s ${os} libclang names no libclang-member`);
    pin.libclang = {...Object.fromEntries(fields.map(field => [field, pin[`libclang-${field}`]])), members};
    for (const field of fields) delete pin[`libclang-${field}`];
    checkArchive(pin.libclang, `${what}'s libclang`, os);
  }
  return pin;
}
// The released Ammon a pin names for a platform: its name (ammon-<tag>-<os>-x86_64, what the
// released Ammon prints for `ammon version` and writes in its report), its zip (<name>.zip,
// holding the folder <name>), the zip's url and SHA-256.
export function ammonRelease(text, platform = process.platform) {
  const pin = readPin(text, platform, ['name', 'archive', 'url', 'sha256'], ammonFile), os = osName(platform);
  if (!new RegExp(`^ammon-[\\w.+-]+-${os}-x86_64$`).test(pin.name)) throw new Error(`${ammonFile} names ${pin.name} for ${os}, not a released Ammon (ammon-<tag>-${os}-x86_64)`);
  if (pin.archive !== `${pin.name}.zip`) throw new Error(`${ammonFile}'s ${os} archive is ${pin.archive}, not ${pin.name}.zip`);
  return pin;
}

// The Ammon pin a build in cwd reads: the checkout's own release/ammon.pin when it holds one (the
// world's root), else the root's at the head of its branch (outsideList, as the outside list is
// read), or at sha when one is given. Returns {from: checkout or the root's owner/name, sha (the
// root's commit, or null for the checkout), text}. get is lib.mjs request's shape.
export async function resolveAmmon({cwd = process.cwd(), sha = null, token = process.env.PRIVATE_GIT_TOKEN, get = request, base = forgejo} = {}) {
  const own = path.join(cwd, ...ammonFile.split('/'));
  if (fs.existsSync(own)) return {from: 'checkout', sha: null, text: fs.readFileSync(own, 'utf8')};
  const repo = outsideList.repository;
  if (!sha) {
    const branch = await get(`${base}/api/v1/repos/${repo}/branches/${encodeURIComponent(outsideList.branch)}`, {token, allow404: true});
    sha = branch?.commit?.id;
    if (!sha) throw new Error(`${repo} has no branch ${outsideList.branch} to read ${ammonFile}, the Ammon every C build uses, from`);
  }
  const text = await get(`${base}/api/v1/repos/${repo}/raw/${ammonFile.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`, {token, allow404: true, text: true});
  if (text === null) throw new Error(`${repo} at ${sha.slice(0, 12)} has no ${ammonFile}, the Ammon every C build uses`);
  return {from: repo, sha, text};
}
// What a check's fingerprint takes of the pin (fingerprints.mjs): each OS's released Ammon by
// name and SHA-256, so a pass is never reused once the pin moves.
export const ammonPinned = text => Object.fromEntries(['win32', 'linux'].map(platform => [osName(platform), (({name, sha256}) => ({name, sha256}))(ammonRelease(text, platform))]));

// The pinned Ammon on this runner, kept per release name (lib.mjs kept c/ammon-release/<name>):
// fetched through Artifact Keeper, checked by SHA-256, unpacked beside its place with its
// .ammon-sha256 marker written last, and moved in by one rename, so jobs installing it at once
// leave one whole copy and a folder without the marker never finished. fetch is waitingFetch's
// shape. Returns {ammon: the program's path, fetched}.
export async function installAmmon(pin, {root = kept('c/ammon-release'), fetch = waitingFetch, platform = process.platform} = {}) {
  const program = `ammon${platform === 'win32' ? '.exe' : ''}`, dir = path.join(root, pin.name);
  const installed = at => fs.existsSync(path.join(at, program)) && fs.existsSync(path.join(at, '.ammon-sha256')) && fs.readFileSync(path.join(at, '.ammon-sha256'), 'utf8').trim() === pin.sha256;
  if (installed(dir)) return {ammon: path.join(dir, program), fetched: false};
  const response = await fetch(pin.url, {redirect: 'error', timeout: 600000});
  if (!response.ok) throw new Error(`Ammon's download: HTTP ${response.status} for ${pin.url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== pin.sha256) throw new Error(`${pin.url} has SHA-256 ${hash(bytes)}, not the pinned ${pin.sha256}`);
  const unpack = fs.mkdtempSync(path.join(root, `${pin.name}.unpack-`)), unpacked = path.join(unpack, pin.name);
  try {
    for (const [name, data] of Object.entries(unzipSync(bytes))) {
      const parts = name.split('/');
      if (parts[0] !== pin.name || parts.some(part => part === '..' || part === '.') || name.includes('\\')) throw new Error(`${pin.archive} holds ${name}, outside its folder ${pin.name}`);
      if (name.endsWith('/')) continue;
      const target = path.join(unpack, ...parts);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, data);
    }
    if (!fs.existsSync(path.join(unpacked, program))) throw new Error(`${pin.archive} holds no ${pin.name}/${program}`);
    fs.chmodSync(path.join(unpacked, program), 0o755);
    fs.writeFileSync(path.join(unpacked, '.ammon-sha256'), pin.sha256);
    if (installed(dir)) return {ammon: path.join(dir, program), fetched: true};
    // A folder without its marker never finished installing.
    if (fs.existsSync(dir)) fs.rmSync(dir, {recursive: true, force: true});
    try { fs.renameSync(unpacked, dir); } catch (error) { if (!installed(dir)) throw error; }
  } finally { fs.rmSync(unpack, {recursive: true, force: true}); }
  return {ammon: path.join(dir, program), fetched: true};
}
// The pinned toolchain in Ammon's home, as `ammon toolchain` installs it, with its libclang piece when
// the pin names one (Ammon's check steps load it, ORD-1137). Returns {dir, fetched, libclang: the
// piece's folder, or null}.
export async function installToolchain(home, pin, {fetch = waitingFetch} = {}) {
  const main = await installPiece(home, pin, {wants: path.join('bin', `clang${exe}`), fetch});
  if (!pin.libclang) return {...main, libclang: null};
  const piece = await installPiece(home, pin.libclang, {fetch});
  return {dir: main.dir, fetched: main.fetched || piece.fetched, libclang: piece.dir};
}
// One piece of the toolchain in home/toolchain/<name>, read by Ammon from the same folder and
// marker (src/toolchain.c). It is fetched through Artifact Keeper and checked by SHA-256. The
// whole archive is unpacked, or only its members, beside its place. Its .ammon-sha256 marker is
// written, and it is moved in by one rename. So a folder without the marker never finished, and
// jobs installing it at once leave one whole copy. wants is a file the piece must hold.
export async function installPiece(home, piece, {wants = null, fetch = waitingFetch} = {}) {
  const folder = path.join(home, 'toolchain'), dir = path.join(folder, piece.name), members = piece.members || [];
  const installed = at => (!wants || fs.existsSync(path.join(at, wants))) && fs.existsSync(path.join(at, '.ammon-sha256')) && fs.readFileSync(path.join(at, '.ammon-sha256'), 'utf8').trim() === piece.sha256;
  if (installed(dir)) return {dir, fetched: false};
  fs.mkdirSync(folder, {recursive: true});
  const response = await fetch(piece.url, {redirect: 'error', timeout: 600000});
  if (!response.ok) throw new Error(`the toolchain's download: HTTP ${response.status} for ${piece.url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== piece.sha256) throw new Error(`${piece.url} has SHA-256 ${hash(bytes)}, not the pinned ${piece.sha256}`);
  const unpack = fs.mkdtempSync(path.join(folder, `${piece.name}.unpack-`));
  try {
    const archive = path.join(unpack, piece.archive), unpacked = path.join(unpack, piece.name);
    fs.writeFileSync(archive, bytes);
    run(tar, ['-xf', archive, '-C', unpack, ...members.map(member => `${piece.name}/${member}`)]);
    for (const want of [wants, ...members].filter(Boolean)) {
      if (!fs.existsSync(path.join(unpacked, want))) throw new Error(`${piece.archive} holds no ${piece.name}/${want}`);
    }
    fs.writeFileSync(path.join(unpacked, '.ammon-sha256'), piece.sha256);
    if (installed(dir)) return {dir, fetched: true};
    // A folder without its marker never finished installing.
    if (fs.existsSync(dir)) fs.rmSync(dir, {recursive: true, force: true});
    try { fs.renameSync(unpacked, dir); } catch (error) { if (!installed(dir)) throw error; }
  } finally { fs.rmSync(unpack, {recursive: true, force: true}); }
  return {dir, fetched: true};
}

// Ammon's --report: a JSON line a step ({"kind": compile, link, generate, test or pull, "label",
// "ms", "hit", "exit", and on later Ammons "key" and "component"), a line a component of a run
// over several ({"kind": "component", "name", "key", "uses"}: key covers its own units and those
// of every component it uses), and a last summary line ({"summary": true, "ok", "steps", "hits",
// "ran", "failed", "ms", "key_ms", and "program_inputs_key": the program's link inputs with the
// stamp unit left out, and "ammon": the Ammon that ran}). An Ammon with the cold guard (ORD-1082)
// adds a line a step it refused ({"kind": "cold", "label", "why"}) and the summary's "explained"
// and "refused". Returns {steps: [{how: ran, hit or FAIL, ms, step, label}], components:
// [{name, key, uses}], cold: [{label, why}], summary}; a line cut short is dropped.
export function readReport(text) {
  const steps = [], components = [], cold = [];
  let summary = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.summary) {
      summary = {ok: record.ok, steps: record.steps, hits: record.hits, ran: record.ran, failed: record.failed, ms: Math.round(record.ms), keyMs: record.key_ms};
      if (record.program_inputs_key) summary.programInputsKey = record.program_inputs_key;
      // Which Ammon built it: a release's name, or `development` (romaine-life/ammon#28).
      if (record.ammon) summary.ammon = record.ammon;
      if (record.refused !== undefined) Object.assign(summary, {explained: record.explained, refused: record.refused});
      // The house store's part (romaine-life/ammon#44, ORD-1144): its hits, those another machine
      // wrote, and test programs linked whose runs then hit, which should be none.
      if (record.store_hits !== undefined) Object.assign(summary, {storeHits: record.store_hits, storeElsewhere: record.store_elsewhere, relinked: record.relinked});
    } else if (record.kind === 'component') components.push({name: record.name, key: record.key, uses: record.uses || []});
    else if (record.kind === 'cold') cold.push({label: record.label, why: record.why});
    else {
      const step = {how: record.hit ? 'hit' : record.exit === 0 ? 'ran' : 'FAIL', ms: record.ms, step: record.kind, label: record.label};
      if (record.writer !== undefined) step.writer = record.writer; // a store hit's: "<machine> <job>"
      if (record.relinked) step.relinked = true;
      steps.push(step);
    }
  }
  return {steps, components, cold, summary};
}

// `First-fill: <reason>` lines (kb run-build) in a pull request's body or a dispatch input: a
// reason for the log, never a pass. The cold guard alone decides what may build, and no line, input
// or variable switches it off.
export const firstFillReasons = text => [...String(text || '').matchAll(/^[ \t]*First-fill:[ \t]*(.*\S)[ \t]*$/gim)].map(match => match[1]);

// The reasons this run's pull request gives, from the event the runner wrote (a push or dispatch
// has none).
export function eventFirstFill(env = process.env) {
  try { return firstFillReasons(JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.body); } catch { return []; }
}

// What the cold guard said of a run, for the log: the misses it saw causes for and the steps it
// refused (none of a refused round ran), with any First-fill reasons beside them, which change
// nothing. An Ammon before the guard says nothing, and neither does this.
export function guardLines({summary, cold = []}, reasons = []) {
  if (summary?.refused === undefined && !cold.length) return [];
  const refused = summary?.refused ?? cold.length;
  const lines = [`the cold guard: ${summary?.explained ?? 0} misses with a cause it saw; ${refused} refused`];
  for (const step of cold) lines.push(`  refused ${step.label}: ${step.why}`);
  if (reasons.length) lines.push(`First-fill, as given (only logged; the guard decides, kb run-build): ${reasons.join('; ')}`);
  if (refused) lines.push(`::error title=Cold cache::Ammon refused ${refused} step${refused === 1 ? '' : 's'} with no cause it could see, before any of them ran (kb run-build): the cache is cold`);
  return lines;
}

// A runner's Ammon cache has no size cap (kb warm-build-caches-not-size-limited: CI speed comes
// first, so warm caches are never evicted to save disk). The 20G cap it had (ORD-411) was smaller
// than one world pass stores (about 50 GB on Windows, 33 GB and 14 GB for Linux's ASan and TSan
// passes), so each batch evicted the last one's entries and rebuilt nearly everything (ORD-1072).
// AMMON_CACHE_CAP on the runner still overrides it.
// An Ammon from machineHomeRelease on has its own cap and reads neither.
export const runnerCacheCap = 'none';

// The first Ammon release whose home is the machine's (ORD-1136): the folder named in the file
// `home` in %ProgramData%\ammon (Windows) or /etc/ammon. It reads no AMMON_HOME or
// AMMON_CACHE_CAP and refuses to build without the file.
export const machineHomeRelease = 'v0.1.9';
export const takesMachineHome = release => releaseAtLeast(release, machineHomeRelease);
// The folder holding the machine's Ammon files (home, store) on a platform.
export const machineDir = (platform = process.platform, env = process.env) =>
  platform === 'win32' ? path.win32.join(env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData', 'ammon') : '/etc/ammon';
// The machine's Ammon home, as Ammon reads it: the file's first line that isn't blank or a #
// comment. A runner without the file can't build with that Ammon, and says which file it lacks.
export function machineHome({platform = process.platform, env = process.env, read = file => fs.readFileSync(file, 'utf8')} = {}) {
  const file = (platform === 'win32' ? path.win32 : path.posix).join(machineDir(platform, env), 'home');
  let text;
  try { text = read(file); } catch (error) {
    throw new Error(`this runner names no Ammon home (${file}: ${error.code || error.message}); an Ammon from ${machineHomeRelease} refuses to build without it (home-sync writes it on a PC, the runner's sidecar on the cluster)`);
  }
  const home = String(text).split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'));
  if (!home) throw new Error(`${file} names no folder: an Ammon from ${machineHomeRelease} refuses to build without one`);
  return home;
}
// The environment a job's Ammon runs take for its home: AMMON_HOME for an older Ammon, nothing
// for one that reads the machine's home.
export const homeEnv = (release, home) => takesMachineHome(release) ? {} : {AMMON_HOME: home};

// What bounds the disk instead: only what no build uses again is removed (kb
// ci-node-disk-warm-caches-stay). Every hit marks its entry, and a world batch hits everything the
// world still uses, so an entry no build has used in a day of activity is superseded. Idle time
// isn't activity: a gap of more than an hour between a home's builds doesn't count toward the day,
// so a quiet weekend never empties a home. Each home keeps its builds' clock in pruneFile: {last:
// when its last build ended, gaps: [[from, to]] the idle spells still within reach, pruned: when it
// was last pruned}, all in ms. A home is pruned at most once an hour, after a build.
export const pruneFile = 'ci-prune.json';
export const pruneKeep = 24 * 3600 * 1000, pruneIdle = 3600 * 1000, pruneEvery = 3600 * 1000;
export function readClock(home) {
  try {
    const clock = JSON.parse(fs.readFileSync(path.join(home, pruneFile), 'utf8'));
    const gaps = Array.isArray(clock.gaps) ? clock.gaps.filter(gap => Array.isArray(gap) && gap.length === 2 && gap.every(Number.isFinite)) : [];
    return {last: Number(clock.last) || 0, pruned: Number(clock.pruned) || 0, gaps};
  } catch { return {last: 0, pruned: 0, gaps: []}; }
}
// The clock after a build that ran from start to end: the idle spell before it, if any, recorded.
export function tick(clock, start, end) {
  const gaps = [...clock.gaps];
  if (clock.last && start - clock.last > pruneIdle) gaps.push([clock.last, start]);
  return {...clock, last: Math.max(clock.last, end), gaps};
}
// How old an entry may be at now and still have been used within keep of activity: keep plus each
// idle spell since. Spells older than that are dropped from the clock.
export function pruneAge(clock, now, keep = pruneKeep) {
  let age = keep;
  const kept = [];
  for (const [from, to] of [...clock.gaps].sort((a, b) => b[1] - a[1])) {
    if (to < now - age) break;
    age += to - from;
    kept.unshift([from, to]);
  }
  return {age, gaps: kept};
}
function writeClock(home, clock) {
  try {
    const file = path.join(home, pruneFile), part = `${file}.${process.pid}`;
    fs.writeFileSync(part, JSON.stringify(clock));
    fs.renameSync(part, file);
  } catch (error) { console.log(`Ammon's prune clock in ${home} wasn't written: ${error.message}`); }
}
// After a build in home: its clock moved on and, once an hour, `ammon cache prune --older-than` the
// age a day of activity gives. A prune that fails is reported and never fails the job. prune is
// spawnSync's shape. Returns {age, pruned}, or null for a home that doesn't exist.
export function tendHome(ammon, home, {start, end = Date.now(), env = {}, prune = spawnSync, log = console.log} = {}) {
  if (!home || !fs.existsSync(home)) return null;
  const ticked = tick(readClock(home), start ?? end, end);
  const {age, gaps} = pruneAge(ticked, end), clock = {...ticked, gaps};
  const due = end - clock.pruned >= pruneEvery;
  if (due) {
    clock.pruned = end;
    const older = `${Math.ceil(age / 1000)}s`;
    const ran = prune(ammon, ['cache', 'prune', '--older-than', older], {env: childEnvironment({...env, AMMON_HOME: home}), encoding: 'utf8', windowsHide: true});
    const said = `${ran.stdout || ''}${ran.stderr || ''}`.trim();
    log(ran.status === 0 ? said : `ammon cache prune --older-than ${older} exited ${ran.status}: ${said || ran.error?.message || ''}`);
  }
  writeClock(home, clock);
  return {age, pruned: due};
}

// The house build cache (ORD-1075; romaine-life/ammon's README, The house store): every build
// reads upstairspc's `ammon cache serve` after its own home, at the address the machine names
// (/etc/ammon/store on the cluster runner, %ProgramData%\ammon\store on a home PC), and only CI's
// builds write to it. A writer gives Ammon --store-token, a file holding the store's token, which
// nelsong6/openbao signs for this job alone: the job signs in with its own Forgejo identity as
// ammon-store (a push, dispatch or schedule of this suite's ci.yml or world.yml from
// pipeline-templates' main) or ammon-store-pr (an ix/* pull request's), and reads
// identity/oidc/token/ammon-store, an hour's token whose `job` claim is the job's Forgejo subject.
// The store keeps what main, anvil/world and tags wrote apart, for release builds. Ammon reads the
// file before each entry it writes, so the token is renewed in it every half hour while Ammon
// runs. A job that isn't admitted, or an Ammon older than storeTokenRelease, builds as before,
// reading the store and writing nothing.
export const storeTokenRelease = 'v0.1.2';
export const storeRenewEvery = 30 * 60 * 1000;
export const storeRole = (env = process.env) => env.GITHUB_EVENT_NAME === 'pull_request' ? 'ammon-store-pr' : 'ammon-store';
export const takesStoreToken = release => releaseAtLeast(release, storeTokenRelease);

// One store token: signed in as storeRole, the token read, the five-minute sign-in given back.
export async function mintStoreToken({env = process.env, call = baoCall, token = jobToken} = {}) {
  const role = storeRole(env);
  const login = await call(`${bao}/v1/auth/forgejo/login`, {method: 'POST', body: {role, jwt: await token('openbao', env)}, what: `sign-in as ${role}`});
  const signedIn = login.auth.client_token;
  try {
    const read = await call(`${bao}/v1/identity/oidc/token/ammon-store`, {token: signedIn, what: "read of the house build cache's token"});
    return read.data.token;
  } finally {
    await call(`${bao}/v1/auth/token/revoke-self`, {method: 'POST', token: signedIn, what: 'token revoke'}).catch(() => {});
  }
}

// The writer for one Ammon run of release (the pin's fields): {args: Ammon's --store-token, stop()},
// or no args when this job doesn't write. Never fails the job: a refused sign-in is said once.
export async function storeWriter(release, {env = process.env, mint = mintStoreToken, log = console.log, every = storeRenewEvery} = {}) {
  const none = {args: [], stop() {}};
  if (!takesStoreToken(release) || !env.ACTIONS_ID_TOKEN_REQUEST_URL) return none;
  let token;
  try { token = await mint({env}); } catch (error) {
    log(`Not writing the house build cache: ${error.message}`);
    return none;
  }
  const dir = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'ammon-store-')), file = path.join(dir, 'token');
  const write = text => {
    const part = `${file}.part`;
    fs.writeFileSync(part, text, {mode: 0o600});
    fs.renameSync(part, file);
  };
  write(token);
  let stopped = false;
  const renew = () => mint({env}).then(text => { if (!stopped) write(text); })
    .catch(error => { if (!stopped) log(`The house build cache's token wasn't renewed: ${error.message}`); });
  const timer = setInterval(renew, every);
  timer.unref?.();
  return {args: ['--store-token', file], stop() { stopped = true; clearInterval(timer); fs.rmSync(dir, {recursive: true, force: true}); }};
}

// One Ammon run, its output passed through as it comes, and its report read: {status, steps,
// summary}. env carries the home's environment (homeEnv): with AMMON_HOME in it (an Ammon before
// machineHomeRelease), the run is uncapped and a build (not a pull) tends that home after it
// (tendHome); without, Ammon keeps its own home. Given the pin's release, it writes the house build
// cache when this job may (storeWriter).
export async function runAmmon(ammon, args, {cwd = process.cwd(), env = {}, release = null, writer = storeWriter} = {}) {
  const report = path.join(fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'ammon-report-')), 'report.jsonl');
  const ownHome = env.AMMON_HOME || null;
  const capped = ownHome ? {AMMON_CACHE_CAP: process.env.AMMON_CACHE_CAP || runnerCacheCap, ...env} : env;
  const store = release && args[0] !== 'pull' ? await writer(release) : {args: [], stop() {}};
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(ammon, [...args, ...store.args, '--report', report], {cwd, env: childEnvironment(capped), stdio: 'inherit', windowsHide: true});
    child.on('error', error => { store.stop(); reject(error); });
    child.on('close', status => {
      store.stop();
      let read = {steps: [], components: [], cold: [], summary: null};
      try { read = readReport(fs.readFileSync(report, 'utf8')); } catch { /* no report: Ammon stopped before writing one */ }
      fs.rmSync(path.dirname(report), {recursive: true, force: true});
      if (ownHome && args[0] !== 'pull') {
        try { tendHome(ammon, ownHome, {start, env: capped}); } catch (error) { console.log(`Tending Ammon's home failed: ${error.message}`); }
      }
      resolve({status, ...read});
    });
  });
}

// A release build's report says the pinned Ammon ran (name: the pin's ammon-<tag>-<os>-x86_64),
// or the build is refused.
export function checkBuiltBy(summary, name) {
  const by = summary?.ammon;
  if (by !== name) throw new Error(by === 'development'
    ? `a development Ammon (built from source) made this build, and only the pinned ${name} builds a release`
    : `the build's report names ${by ? `the Ammon ${by}` : 'no Ammon'}, not the pinned ${name}: only that one builds a release`);
}

// The version line the job prints first: which Ammon and which toolchain.
export const describe = (release, pinned, toolchain) => `Ammon ${release.name} (${pinned.from === 'checkout' ? `this checkout's ${ammonFile}` : `${pinned.from}'s ${ammonFile} at ${pinned.sha.slice(0, 12)}`}), toolchain ${toolchain.name} (sha256 ${toolchain.sha256.slice(0, 16)}...)`;

// The toolchain pin a released Ammon carries, as it prints it.
export function ammonToolchainPin(ammon) {
  const printed = spawnSync(ammon, ['toolchain', '--pin'], {encoding: 'utf8', windowsHide: true});
  if (printed.status !== 0) throw new Error(`${ammon} toolchain --pin exited ${printed.status}: ${(printed.stderr || '').trim()}`);
  return toolchainPin(printed.stdout);
}

// The first Ammon release that takes --test-key COMPONENT=TEXT, a test tool in the keys of its
// users' test runs alone (ORD-1072). With it, a job's home isn't named by its tools (c/test.mjs
// ammonHomeName). The tag of a pin's release name: ammon-<tag>-<os>-x86_64.
export const testKeyRelease = 'v0.1.3';
const tagParts = tag => /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1).map(Number) ?? null;
// Whether the pin's release is tag or later; a name that isn't a release's is never.
export function releaseAtLeast(release, tag) {
  const have = tagParts(/^ammon-(.+)-(?:windows|linux|macos)-x86_64$/.exec(release?.name || '')?.[1] || ''), want = tagParts(tag);
  if (!have) return false;
  for (let i = 0; i < 3; i++) if (have[i] !== want[i]) return have[i] > want[i];
  return true;
}
export const takesTestKey = release => releaseAtLeast(release, testKeyRelease);

// The first Ammon release that takes --check-all: a world build runs the house checks of every
// component, each file with its own build's arguments, not only the main one's (ORD-1148, the
// world scan as part of Ammon, kb no-one-off-processes). The world's test job passes it (c/world.mjs).
export const checkAllRelease = 'v0.1.12';
export const takesCheckAll = release => releaseAtLeast(release, checkAllRelease);

// The pinned Ammon ready to run on this runner, with the toolchain it pins, each kept.
// phase(name, label, fn) times each (test.mjs's phase); cwd is the checkout it builds (whose own
// release/ammon.pin, if any, it reads); home is the home's folder for an Ammon before
// machineHomeRelease, or a function of the release that gives it (one from machineHomeRelease
// takes the machine's, machine()). Returns {ammon, home, env: the runs' homeEnv, toolchain,
// release: the pin's fields for this OS, pinned: resolveAmmon's, line: describe's}.
// While the pin is older than machineHomeRelease, a runner that names a machine home gets the
// toolchain there too: a program built from a newer Ammon's source reads that home and not
// AMMON_HOME (Ammon's own tests, test/home.h), and the runner's home is new (ORD-1146). This goes
// once the pin reaches machineHomeRelease.
export async function setupAmmon({phase = (name, label, fn) => fn(), home = () => process.env.AMMON_HOME || kept('ammon'), cwd = process.cwd(), log = console.log, resolve = resolveAmmon, install = installAmmon, machine = machineHome, toolchainPin = ammonToolchainPin, installTools = installToolchain} = {}) {
  const pinned = await phase('fetch', 'Ammon pin', () => resolve({cwd}));
  const release = ammonRelease(pinned.text);
  if (takesMachineHome(release)) home = machine();
  else if (typeof home === 'function') home = home(release);
  log(`Ammon's home: ${home}${takesMachineHome(release) ? " (the machine's)" : ' (AMMON_HOME)'}`);
  const {ammon, fetched} = await phase('fetch', 'Ammon', () => install(release));
  log(fetched ? `Ammon: fetched ${release.name} into ${path.dirname(ammon)}` : `Ammon: kept ${ammon}`);
  const pin = toolchainPin(ammon), line = describe(release, pinned, pin);
  log(line);
  const toolchain = await phase('fetch', 'toolchain', () => installTools(home, pin));
  log(toolchain.fetched ? `toolchain: fetched and unpacked into ${toolchain.dir}` : `toolchain: kept in ${toolchain.dir}`);
  if (toolchain.libclang) log(`toolchain: libclang in ${toolchain.libclang}`);
  if (!takesMachineHome(release)) {
    let named = null;
    try { named = machine(); } catch { /* this runner names no machine home */ }
    if (named && path.resolve(named) !== path.resolve(home)) {
      const there = await phase('fetch', 'toolchain', () => installTools(named, pin));
      log(`toolchain: ${there.fetched ? 'fetched and unpacked into' : 'kept in'} ${there.dir} too, the machine's home, for programs a newer Ammon's source builds`);
    }
  }
  return {ammon, home, env: homeEnv(release, home), toolchain, release, pinned, line};
}
