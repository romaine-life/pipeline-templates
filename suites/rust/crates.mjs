// The world's outside crates, from one list (ORD-128, ORD-125 piece 3; kb world-outside-crates-one-list).
//
// Nelson, 2026-12-06 (ORD-45): the world's crates.io crates are declared once, in a list in ix/ix
// beside the lock (crates.toml), and components don't control them: "it's more honest, even though
// hidden, to have a hidden injection ... that says 'you don't control this about yourself.'" anvil,
// when it writes a component's landing commit, and a wrapper for local cargo, inject each
// component's manifest from the list. This file is the one implementation: anvil's image carries
// these suites (/opt/ci-suites), so Go anvil and its Rust port run it as CI and the local wrapper do.
//
// Phase 1 (this): a component still names its crates, their features and targets; the version of
// every crates.io requirement is the list's, written as a version line ("0.22.1", a caret
// requirement: not `*`, which "signals i don't care", and not an `=` pin, which would break an
// outside program taking a world crate by tag). A crate the list doesn't hold is refused: it enters
// the world by an ix/ix pull request on the list first. Phase 2 (ORD-128) generates the dependency
// tables themselves.
//
// The list:
//
//   [crates]
//   anyhow = "1.0.100"
//   base64 = { version = "0.22.1", held = { "0.23.1" = ["ix/spotify-player", "ix/window"] } }
//
//   [next]                          # at most one speculative move in the world
//   crates = { base64 = "0.23.0" }  # crates that move together
//   approved-by = "Nelson"
//   approved = "2026-12-08"
//   request = "ORD-nnn"
//
// Each crate's exact version (the lock's, for a crate the world builds). `held` is the other lines
// the world still carries and the components on each (31 crates were declared on more than one line
// when the list began, 2026-12-07); a held component keeps the line it declares, every other one
// takes the crate's version. Held lines only shrink (crates.mjs check). Nothing derived (who uses a
// crate, what a change brings) is written in the list.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import TOML from '@iarna/toml';
import semver from 'semver';
import {accepts, crateIndex, indexPath} from './lock-links.mjs';
import {lockPackages} from './world.mjs';
import {request} from '../lib.mjs';
import {server} from '../world.mjs';

export const listFile = 'crates.toml';
export const listURL = 'https://forgejo.romaine.life/ix/ix/raw/branch/main/crates.toml';

const exact = version => typeof version === 'string' && semver.valid(version) === version.replace(/\+.*$/, '') && !/^[=^~<>*]/.test(version);

// A version's line: what a caret requirement on it accepts (1.4.2 -> "1", 0.22.1 -> "0.22", 0.0.3 -> "0.0.3").
export function line(version) {
  const v = semver.parse(String(version).replace(/\+.*$/, ''));
  if (!v) return null;
  return v.major ? `${v.major}` : v.minor ? `0.${v.minor}` : `0.0.${v.patch}`;
}

// The list's text read and checked: {crates: Map name -> {version, held: Map version -> [repos]}, next}.
export function readList(text) {
  let data;
  try { data = TOML.parse(text); } catch (error) { throw new Error(`${listFile} isn't TOML: ${error.message}`); }
  const problems = [], crates = new Map();
  for (const [name, value] of Object.entries(data.crates || {})) {
    const entry = typeof value === 'string' ? {version: value} : value;
    if (!exact(entry.version)) { problems.push(`${name}: "${entry.version}" isn't an exact version`); continue; }
    const held = new Map();
    for (const [version, repos] of Object.entries(entry.held || {})) {
      if (!exact(version)) problems.push(`${name}: held "${version}" isn't an exact version`);
      else if (line(version) === line(entry.version)) problems.push(`${name}: held ${version} is on the crate's own line, ${line(entry.version)}`);
      else if (!Array.isArray(repos) || !repos.length || repos.some(repo => typeof repo !== 'string' || !repo.includes('/'))) problems.push(`${name}: held ${version} names no owner/repo list`);
      else held.set(version, repos.map(repo => repo.toLowerCase()));
    }
    for (const key of Object.keys(entry)) if (!['version', 'held'].includes(key)) problems.push(`${name}: unknown key ${key}`);
    crates.set(name, {version: entry.version, held});
  }
  let next = null;
  if (data.next) {
    const moves = new Map(Object.entries(data.next.crates || {}));
    if (!moves.size) problems.push('[next] names no crates');
    for (const [name, version] of moves) {
      if (!exact(version)) problems.push(`[next] ${name}: "${version}" isn't an exact version`);
      else if (crates.get(name)?.version === version) problems.push(`[next] ${name}: ${version} is already the crate's version`);
    }
    for (const key of ['approved-by', 'approved', 'request']) if (!data.next[key]) problems.push(`[next] has no ${key}: a speculative version is recorded with its approval`);
    next = {crates: moves, approvedBy: data.next['approved-by'], approved: String(data.next.approved ?? ''), request: data.next.request};
  }
  for (const key of Object.keys(data)) if (!['crates', 'next'].includes(key)) problems.push(`unknown table [${key}]`);
  if (problems.length) throw new Error(`${listFile}: ${problems.join('; ')}`);
  return {crates, next};
}

// The version a component (repo, owner/name) takes of a crate it requires with `declared`: the next
// version when asked for and the list has one; a held line the component is named on whose version
// its requirement accepts; else the crate's version. null when the list doesn't hold the crate.
export function versionFor(list, crate, repo, declared, {next = false} = {}) {
  const entry = list.crates.get(crate);
  const ahead = next && list.next?.crates.get(crate);
  if (ahead) return ahead;
  if (!entry) return null;
  const own = String(repo || '').toLowerCase();
  if (declared && !acceptsSafe(declared, entry.version)) {
    for (const [version, repos] of entry.held) if (repos.includes(own) && acceptsSafe(declared, version)) return version;
  }
  return entry.version;
}
const acceptsSafe = (req, version) => { try { return accepts(req, version.replace(/\+.*$/, '')); } catch { return false; } };

// --- The manifest's edit -------------------------------------------------------------------------

// A header's dependency table: {kind, dep} for `[dependencies]`, `[target.'x'.dev-dependencies]`,
// `[workspace.dependencies]` (dep null), or `[dependencies.serde]` (dep "serde"); null for any other.
function dependencyHeader(header) {
  const keys = splitKey(header);
  if (!keys) return null;
  let i = 0;
  if (keys[0] === 'target' && keys.length >= 3) i = 2;
  else if (keys[0] === 'workspace' && keys[1] === 'dependencies') i = 1;
  if (!/^(dev-|build-|dev_|build_)?dependencies$/.test(keys[i] || '')) return null;
  if (keys[0] === 'workspace' && i !== 1) return null;
  if (keys.length === i + 1) return {dep: null};
  if (keys.length === i + 2) return {dep: keys[i + 1]};
  return null;
}

// A dotted TOML key's parts (bare or quoted), or null.
function splitKey(text) {
  const parts = [];
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  let at = 0;
  while (at < text.length) {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) return null;
    parts.push(m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : m[2] ?? m[3]);
    at = re.lastIndex;
    if (!m[4]) break;
  }
  return at >= text.trimEnd().length ? parts : null;
}

// Where a line's value ends: brackets and braces balanced, strings skipped, a comment cut.
function balance(text, depth = 0) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#') break;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return depth;
}

// A dependency entry as TOML reads it.
function entryOf(valueText) {
  try { return TOML.parse(`x = ${valueText}`).x; } catch { return undefined; }
}

const fromRegistry = entry => entry !== undefined && (typeof entry === 'string'
  || (typeof entry === 'object' && !entry.git && !entry.path && entry.workspace !== true));

// Every crates.io requirement in a manifest's text: {key, crate, declared, edit(version) -> new text}.
// An entry is `name = "req"`, `name = { version = "req", ... }` (over lines too), `name.version =
// "req"`, or a `[dependencies.name]` table's `version = "req"` line.
function requirements(text) {
  const lines = text.split(/(?<=\n)/);
  const found = [];
  let table = null; // {dep} while in a dependency table
  let sub = null;   // a [dependencies.name] table: {key, versionLine, entry lines}
  const closeSub = () => {
    if (!sub) return;
    const body = sub.lines.map(i => lines[i]).join('');
    let entry;
    try { entry = TOML.parse(body); } catch { entry = undefined; }
    if (fromRegistry(entry)) found.push({key: sub.key, crate: entry.package || sub.key, declared: entry.version ?? null, at: sub.versionLine, sub: true, after: sub.header});
    sub = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i], t = raw.trim();
    const header = /^\[([^[\]]+)\]\s*(#.*)?$/.exec(t);
    if (header || /^\[\[/.test(t)) {
      closeSub();
      const dep = header ? dependencyHeader(header[1]) : null;
      table = dep;
      if (dep?.dep) sub = {key: dep.dep, versionLine: null, lines: [], header: i};
      continue;
    }
    if (!table) continue;
    if (sub) {
      sub.lines.push(i);
      if (/^version\s*=/.test(t)) sub.versionLine = i;
      continue;
    }
    const m = /^((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.-]+))\s*=\s*(.*)$/s.exec(t);
    if (!m) continue;
    const keys = splitKey(m[1]);
    if (!keys) continue;
    // A value over lines: gather them until its braces and brackets close.
    let end = i, value = m[2], depth = balance(m[2]);
    while (depth > 0 && end + 1 < lines.length) { end++; value += lines[end]; depth = balance(lines[end], depth); }
    if (keys.length === 2 && keys[1] === 'version') {
      // name.version = "req": the dotted keys' other parts are read with it.
      const rest = lines.filter((l, j) => j !== i && new RegExp(`^\\s*${escape(m[1].split('.')[0])}\\s*\\.`).test(l)).join('');
      const others = rest ? TOML.parse(rest.replace(new RegExp(`^\\s*${escape(m[1].split('.')[0])}\\s*\\.`, 'gm'), '')) : {};
      const entry = {...others, version: entryOf(value)};
      if (fromRegistry(entry)) found.push({key: keys[0], crate: entry.package || keys[0], declared: entry.version, at: i, end, dotted: true});
    } else if (keys.length === 1) {
      const entry = entryOf(value);
      if (entry === undefined) throw new Error(`the dependency ${keys[0]} (line ${i + 1}) can't be read: nothing written`);
      if (fromRegistry(entry)) found.push({key: keys[0], crate: (typeof entry === 'object' && entry.package) || keys[0], declared: typeof entry === 'string' ? entry : entry.version ?? null, at: i, end});
    }
    i = end;
  }
  closeSub();
  return {lines, found};
}
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The text of a manifest with every crates.io requirement set as versionOf(crate, declared) says
// (null: refused). {text, changed: [{crate, from, to}], refused: [{crate, declared}]}.
export function editManifest(text, versionOf) {
  try { TOML.parse(text); } catch (error) { throw new Error(`the manifest can't be read (${error.message.split('\n')[0]}): nothing written`); }
  const {lines, found} = requirements(text);
  const changed = [], refused = [];
  // Later entries first, so earlier positions stay put when a line is added.
  for (const req of [...found].sort((a, b) => (b.at ?? b.after) - (a.at ?? a.after))) {
    const version = versionOf(req.crate, req.declared);
    if (version === null) { refused.push({crate: req.crate, declared: req.declared}); continue; }
    // Build metadata (toml's +spec-1.1.0) means nothing in a requirement; cargo warns of it.
    const to = version.replace(/\+.*$/, '');
    if (req.declared === to) continue;
    const quoted = JSON.stringify(to);
    if (req.sub) {
      if (req.at === null) lines.splice(req.after + 1, 0, `version = ${quoted}\n`);
      else lines[req.at] = lines[req.at].replace(/^(\s*version\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*')/, `$1${quoted}`);
    } else if (req.dotted) {
      lines[req.at] = lines[req.at].replace(/(=\s*)("(?:[^"\\]|\\.)*"|'[^']*')/, `$1${quoted}`);
    } else {
      const span = lines.slice(req.at, req.end + 1).join('');
      const eq = span.indexOf('=');
      const head = span.slice(0, eq + 1), value = span.slice(eq + 1);
      let edited;
      if (/^\s*("(?:[^"\\]|\\.)*"|'[^']*')/.test(value)) edited = value.replace(/^(\s*)("(?:[^"\\]|\\.)*"|'[^']*')/, `$1${quoted}`);
      else if (req.declared !== null) edited = value.replace(/([{,]\s*version\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*')/, `$1${quoted}`);
      else edited = value.replace(/^(\s*\{\s*)/, `$1version = ${quoted}, `);
      lines.splice(req.at, req.end - req.at + 1, ...(head + edited).split(/(?<=\n)/));
    }
    // A requirement that doesn't accept the new version moves to another line: its code may need porting.
    changed.push({crate: req.crate, from: req.declared, to, moved: req.declared !== null && !acceptsSafe(req.declared, to)});
  }
  const out = lines.join('');
  if (changed.length) sameButVersions(text, out);
  return {text: out, changed: changed.reverse(), refused: refused.reverse()};
}

// Refuses (throws) an edit that changed anything but crates.io requirements' versions: both texts
// read as TOML, every such version taken out, must be the same.
function sameButVersions(before, after) {
  let a, b;
  try { a = TOML.parse(before); b = TOML.parse(after); } catch (error) { throw new Error(`the edited manifest isn't TOML (${error.message}): nothing written`); }
  const strip = manifest => {
    const tables = [manifest, manifest.workspace ?? {}, ...Object.values(manifest.target ?? {})];
    for (const table of tables) for (const kind of ['dependencies', 'dev-dependencies', 'build-dependencies', 'dev_dependencies', 'build_dependencies']) {
      for (const [key, value] of Object.entries(table[kind] ?? {})) {
        if (typeof value === 'string') table[kind][key] = '';
        else if (fromRegistry(value)) delete value.version;
      }
    }
    return JSON.stringify(manifest);
  };
  if (strip(a) !== strip(b)) throw new Error('the edit changed more than versions: nothing written');
}

// Every Cargo.toml under dir, as {path (relative, /), text}; target folders, .git and node_modules skipped.
export function manifestsIn(dir) {
  const out = [];
  const walk = sub => {
    for (const entry of fs.readdirSync(path.join(dir, sub), {withFileTypes: true})) {
      const rel = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!['.git', 'target', 'node_modules', '.claude'].includes(entry.name)) walk(rel); }
      else if (entry.name === 'Cargo.toml') out.push({path: rel, text: fs.readFileSync(path.join(dir, rel), 'utf8')});
    }
  };
  walk('');
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

// A component's manifests injected from the list: {files: [{path, text, changed}], refused: [{path, crate, declared}]}.
export function inject(files, {repo, list, next = false}) {
  const results = [], refused = [];
  for (const file of files) {
    const result = editManifest(file.text, (crate, declared) => versionFor(list, crate, repo, declared, {next}));
    for (const r of result.refused) refused.push({path: file.path, ...r});
    results.push({path: file.path, text: result.text, changed: result.changed});
  }
  return {files: results, refused};
}

export function describeRefused(refused, repo) {
  const names = [...new Set(refused.map(r => r.crate))].sort();
  return `${repo} names ${names.length} crate(s) the world's list doesn't hold: ${names.join(', ')} (${refused.map(r => `${r.crate} in ${r.path}`).join('; ')}). ` +
    `A crate enters the world by a pull request on ix/ix's ${listFile} first (kb world-outside-crates-one-list).`;
}

// --- The batch's check ---------------------------------------------------------------------------

// A world batch's list judged (the root's crates.toml at the batch commit), against the lock beside
// it and the list main holds under the batch (baseList, null for none). Refused: a list that isn't
// valid; a held line that grew (a new line, or a component added to one: held lines only shrink);
// a crate dropped from the list that one of our components still takes in the lock; a lock holding
// a listed crate at another version on one of its lines. What the change touches (crates added,
// dropped or moved, and which of our packages take each) is said, never written down.
// {problems, said}.
export function checkList(listText, lockText, baseListText = null, host = server()) {
  const problems = [], said = [];
  let list;
  try { list = readList(listText); } catch (error) { return {problems: [error.message], said}; }
  let base = null;
  try { base = baseListText ? readList(baseListText) : null; } catch { said.push(`main's ${listFile} isn't valid: the change is judged alone`); }
  for (const [name, entry] of list.crates) {
    const before = base?.crates.get(name);
    for (const [version, repos] of entry.held) {
      if (!base) continue;
      const was = before && [...before.held].find(([v]) => line(v) === line(version));
      if (!was) { problems.push(`${name}: held line ${line(version)} is new; held lines only shrink (a move lands with every port at once)`); continue; }
      const added = repos.filter(repo => !was[1].includes(repo));
      if (added.length) problems.push(`${name}: ${added.join(', ')} added to held line ${line(version)}; held lines only shrink`);
    }
  }
  const packages = lockPackages(lockText, host);
  const ours = pkg => pkg.repo !== null;
  const takers = name => [...new Set(packages.filter(pkg => ours(pkg) && pkg.deps.some(i => packages[i].name === name && String(packages[i].source || '').startsWith('registry+'))).map(pkg => pkg.name))].sort();
  for (const [name, entry] of list.crates) {
    const allowed = [entry.version, ...entry.held.keys()];
    for (const pkg of packages) {
      if (pkg.name !== name || !String(pkg.source || '').startsWith('registry+')) continue;
      const same = allowed.find(v => line(v) === line(pkg.version));
      if (same && same.replace(/\+.*$/, '') !== pkg.version.replace(/\+.*$/, '')) problems.push(`${name}: the lock holds ${pkg.version}, the list ${same} on that line`);
      // A line the list doesn't carry is an outside crate's own business, but none of ours may take
      // it: after a line move, every component on the old line moves with it.
      if (!same) {
        const i = packages.indexOf(pkg);
        const on = packages.filter(p => ours(p) && p.deps.includes(i)).map(p => p.name).sort();
        if (on.length) problems.push(`${name}: ${on.join(', ')} still take ${pkg.version}, a line the list doesn't carry; a line move lands with every component on the old line`);
      }
    }
  }
  if (base) {
    for (const [name, entry] of list.crates) {
      const before = base.crates.get(name);
      if (!before) said.push(`added: ${name} ${entry.version}`);
      else if (before.version !== entry.version) said.push(`moved: ${name} ${before.version} -> ${entry.version}${line(before.version) !== line(entry.version) ? ' (a new line)' : ''}; taken by ${takers(name).join(', ') || 'none of ours'}`);
    }
    for (const name of base.crates.keys()) if (!list.crates.has(name)) {
      const still = takers(name);
      if (still.length) problems.push(`${name} is dropped from the list but ${still.join(', ')} still take it`);
      else said.push(`dropped: ${name}`);
    }
    const was = base.next ? [...base.next.crates].map(([n, v]) => `${n} ${v}`).join(', ') : null;
    const now = list.next ? [...list.next.crates].map(([n, v]) => `${n} ${v}`).join(', ') : null;
    if (was !== now) said.push(`next: ${was ?? 'none'} -> ${now ?? 'none'}`);
  }
  return {problems, said};
}

// The plan's check: refuses (throws) a batch whose list check finds problems.
export function requireList(listText, lockText, {baseList = null, host, log = console.log} = {}) {
  const {problems, said} = checkList(listText, lockText, baseList, host);
  log(`world crate list: ${said.length ? said.join('; ') : 'unchanged'}`);
  for (const problem of problems) log(`::error title=World crate list::${problem}`);
  if (problems.length) throw new Error(`the world's ${listFile} has ${problems.length} problem(s), said above (kb world-outside-crates-one-list)`);
}

// The list main holds under a batch: crates.toml at the batch commit's first parent, read from
// Forgejo with a read token; null when it holds none.
export const forgejoBaseList = (token, base = server()) => async (repo, sha) => {
  const commit = await request(`${base}/api/v1/repos/${repo}/git/commits/${sha}?stat=false&verification=false&files=false`, {token});
  const parent = commit?.parents?.[0]?.sha;
  if (!parent) return null;
  return request(`${base}/api/v1/repos/${repo}/raw/${listFile}?ref=${parent}`, {token, allow404: true, text: true});
};

// --- The lock, derived from a list move ----------------------------------------------------------

// What a list change moves: each crate whose version on a line (its own, or a held one) changed,
// {crate, from, to}. A version on a line the base didn't have takes the place of the base's
// version that left (a line move: the crate's own version, or the held one on that line). A crate
// added moves nothing: it enters the lock when a component takes it.
export function listMoves(base, list) {
  const moves = [];
  for (const [crate, entry] of list.crates) {
    const before = base.crates.get(crate);
    if (!before) continue;
    const now = [entry.version, ...entry.held.keys()], was = [before.version, ...before.held.keys()];
    const left = was.filter(v => !now.includes(v));
    for (const to of now.filter(v => !was.includes(v))) {
      const from = left.find(v => line(v) === line(to)) ?? (to === entry.version && left.includes(before.version) ? before.version : null);
      if (from) { moves.push({crate, from, to}); left.splice(left.indexOf(from), 1); }
    }
  }
  return moves;
}

// The lock with each move made in its text, as anvil's lockMove makes a member's: the crate's
// crates.io entry at its old version set to the new one and the new one's checksum (cksumOf), or
// dropped where the lock already holds the new one; every dependency entry naming the old version
// names the new. Every other byte is kept, so nothing else moves; what the new version needs is
// left to `cargo update --workspace`, which anvil runs next. {text, made: [{crate, from, to}]}.
export function moveLock(text, moves, cksumOf) {
  const lines = text.split(/(?<=\n)/);
  const blocks = [];
  for (let i = 0, cur = null; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '[[package]]') { cur = {start: i, end: i}; blocks.push(cur); continue; }
    if (t.startsWith('[')) { cur = null; continue; }
    if (!cur) continue;
    cur.end = i;
    const m = /^(name|version|source|checksum) = "(.*)"$/.exec(t);
    if (m) { cur[m[1]] = m[2]; cur[`${m[1]}Line`] = i; }
  }
  const registry = b => String(b.source || '').startsWith('registry+');
  const made = [], drop = new Set();
  for (const move of moves) {
    const block = blocks.find(b => b.name === move.crate && b.version === move.from && registry(b));
    if (!block) continue;
    if (blocks.some(b => b.name === move.crate && b.version === move.to && registry(b))) drop.add(block);
    else {
      const sum = cksumOf(move.crate, move.to);
      if (!sum) throw new Error(`${move.crate} ${move.to} isn't in the crates index`);
      lines[block.versionLine] = lines[block.versionLine].replace(/"[^"]*"/, JSON.stringify(move.to));
      if (block.checksumLine !== undefined) lines[block.checksumLine] = lines[block.checksumLine].replace(/"[^"]*"/, JSON.stringify(sum));
    }
    made.push(move);
  }
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)"([^" ]+) ([^" ]+)((?: \([^)]*\))?)"(,?\s*)$/.exec(lines[i]);
    if (!m) continue;
    const move = made.find(mv => mv.crate === m[2] && mv.from === m[3] && (!m[4] || m[4].includes('registry+')));
    if (move) lines[i] = `${m[1]}"${m[2]} ${move.to}${m[4]}"${m[5]}`;
  }
  // A dropped block goes with the blank line after it.
  for (const block of [...drop].sort((a, b) => b.start - a.start)) {
    let end = block.end + 1;
    while (end < lines.length && lines[end].trim() === '') end++;
    lines.splice(block.start, end - block.start);
  }
  return {text: lines.join(''), made};
}

// --- The first list ------------------------------------------------------------------------------

// The list the world's state makes: every crates.io crate a component declares directly, at the
// lock's version on the line most components declare it on, each other line held for the
// components declaring it. A crate the lock doesn't hold (a dev-dependency, a fork's optional crate
// the world doesn't turn on) takes the newest version its requirements accept, from the index.
// components: [{repo, files}] at the lock's commits.
export async function survey(lockText, components, {index = crateIndex()} = {}) {
  const lock = TOML.parse(lockText);
  const inLock = new Map();
  for (const p of lock.package || []) if (String(p.source || '').startsWith('registry+')) {
    if (!inLock.has(p.name)) inLock.set(p.name, []);
    inLock.get(p.name).push(p.version);
  }
  const declared = new Map(); // crate -> [{repo, req}]
  for (const {repo, files} of components) for (const file of files) {
    for (const req of requirements(file.text).found) {
      if (!declared.has(req.crate)) declared.set(req.crate, []);
      declared.get(req.crate).push({repo: repo.toLowerCase(), req: req.declared});
    }
  }
  const crates = {}, unresolved = [];
  for (const crate of [...declared.keys()].sort()) {
    const uses = declared.get(crate);
    const locked = (inLock.get(crate) || []).sort(semver.rcompare);
    let published = null;
    const choose = async req => {
      const lockedHit = locked.find(v => acceptsSafe(req ?? '*', v));
      if (lockedHit) return lockedHit;
      published ??= (await index(crate)).filter(e => !e.yanked).map(e => e.vers).sort(semver.rcompare);
      return published.find(v => acceptsSafe(req ?? '*', v) && !semver.prerelease(v)) ?? published.find(v => acceptsSafe(req ?? '*', v)) ?? null;
    };
    const byLine = new Map(); // line -> {version, repos:Set}
    for (const use of uses) {
      const version = await choose(use.req);
      if (!version) { unresolved.push(`${crate} ${use.req} (${use.repo})`); continue; }
      const key = line(version);
      if (!byLine.has(key)) byLine.set(key, {version, repos: new Set()});
      const at = byLine.get(key);
      if (semver.gt(version.replace(/\+.*$/, ''), at.version.replace(/\+.*$/, ''))) at.version = version;
      at.repos.add(use.repo);
    }
    if (!byLine.size) continue;
    const lines = [...byLine.values()].sort((a, b) => b.repos.size - a.repos.size || semver.rcompare(a.version, b.version));
    const [main, ...held] = lines;
    crates[crate] = held.length ? {version: main.version, held: Object.fromEntries(held.map(h => [h.version, [...h.repos].sort()]))} : main.version;
  }
  return {crates, unresolved};
}

// The list's text, one crate a line.
export function listText(crates, {header = ''} = {}) {
  const key = name => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
  const rows = Object.keys(crates).sort().map(name => {
    const value = crates[name];
    if (typeof value === 'string') return `${key(name)} = ${JSON.stringify(value)}`;
    const held = Object.entries(value.held).map(([v, repos]) => `${JSON.stringify(v)} = [${repos.map(r => JSON.stringify(r)).join(', ')}]`).join(', ');
    return `${key(name)} = { version = ${JSON.stringify(value.version)}, held = { ${held} } }`;
  });
  return `${header}[crates]\n${rows.join('\n')}\n`;
}

export const listHeader = `# The world's outside crates (kb world-outside-crates-one-list, ORD-128): every crates.io crate a
# component may use, at the one version the world takes. Components don't choose versions: anvil,
# when it writes a landing commit, and the local wrapper (pipeline-templates suites/rust/crates.mjs
# cargo) write these into each component's Cargo.toml. A crate enters or moves by a pull request
# here. \`held\` is a line the world still carries for the components named, until they're
# ported: it only shrinks. A speculative next version goes in [next], one move
# in the world at a time, with who approved it, when, and the request.
`;

// --- The command ---------------------------------------------------------------------------------

async function readListArg(args) {
  const at = args.indexOf('--list');
  if (at >= 0) return readList(fs.readFileSync(args[at + 1], 'utf8'));
  const response = await fetch(listURL, {signal: AbortSignal.timeout(30000)});
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GET ${listURL}: HTTP ${response.status}`);
  return readList(await response.text());
}
const option = (args, name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : null; };

function repoOf(dir) {
  const run = spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], {encoding: 'utf8'});
  const url = (run.stdout || '').trim().replace(/\.git$/, '');
  const m = /[/:]([^/:]+\/[^/]+)$/.exec(url);
  return m ? m[1].toLowerCase() : null;
}

// inject <dir> --repo <owner/name> [--list <file>] [--next]: writes the component's manifests from
// the list; exits 1 naming each crate the list doesn't hold, writing nothing. No list (ix/ix holds
// no crates.toml yet): nothing to do.
async function injectCommand(args) {
  const dir = path.resolve(args.find((a, i) => !a.startsWith('--') && !['--list', '--repo'].includes(args[i - 1])) || '.');
  const repo = option(args, '--repo') || repoOf(dir);
  if (!repo) throw new Error(`${dir}: no --repo and no origin to name the component by`);
  const list = await readListArg(args);
  if (!list) { console.log(`no ${listFile} in ix/ix: nothing injected`); return 0; }
  const result = inject(manifestsIn(dir), {repo, list, next: args.includes('--next')});
  if (result.refused.length) { console.error(describeRefused(result.refused, repo)); return 1; }
  let n = 0;
  for (const file of result.files) if (file.changed.length) {
    fs.writeFileSync(path.join(dir, file.path), file.text);
    n += file.changed.length;
    console.log(`${file.path}: ${file.changed.map(c => `${c.crate} ${c.from ?? '(none)'} -> ${c.to}${c.moved ? ' (moved line: its code may need porting)' : ''}`).join(', ')}`);
  }
  console.log(`${repo}: ${n} requirement(s) set from the world's list${args.includes('--next') ? ' (with its next versions)' : ''}`);
  return 0;
}

// cargo [--next] [--list <file>] [--repo <owner/name>] -- <cargo args>: the local wrapper. Injects the
// component in the current folder's repository from the list, then runs cargo.
async function cargoCommand(args) {
  const split = args.indexOf('--');
  const own = split >= 0 ? args.slice(0, split) : args, rest = split >= 0 ? args.slice(split + 1) : [];
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], {encoding: 'utf8'}).stdout?.trim() || '.';
  const code = await injectCommand([top, ...own]);
  if (code) return code;
  return spawnSync('cargo', rest, {stdio: 'inherit'}).status ?? 1;
}

// survey --lock <Cargo.lock> --repos <folder of clones> [--out <file>]: the first list, from every
// component's manifests at the lock's commits (read with git from <folder>/<name>).
async function surveyCommand(args) {
  const lockText = fs.readFileSync(option(args, '--lock'), 'utf8');
  const root = option(args, '--repos');
  const commits = new Map();
  for (const p of TOML.parse(lockText).package || []) {
    const m = /^git\+https:\/\/[^/]+\/([^/?#]+\/[^/?#]+?)(?:\.git)?\/?(?:\?[^#]*)?#([0-9a-f]+)$/.exec(p.source || '');
    if (m) commits.set(m[1].toLowerCase(), m[2]);
  }
  const git = (dir, ...a) => {
    const run = spawnSync('git', ['-C', dir, ...a], {encoding: 'utf8', maxBuffer: 1 << 28});
    if (run.status) throw new Error(`git ${a.join(' ')} in ${dir}: ${run.stderr}`);
    return run.stdout;
  };
  const components = [];
  for (const [repo, commit] of [...commits].sort()) {
    const dir = path.join(root, repo.split('/')[1]);
    const files = git(dir, 'ls-tree', '-r', '--name-only', commit).split('\n').filter(f => /(^|\/)Cargo\.toml$/.test(f));
    components.push({repo, files: files.map(f => ({path: f, text: git(dir, 'show', `${commit}:${f}`)}))});
  }
  const {crates, unresolved} = await survey(lockText, components);
  for (const u of unresolved) console.error(`unresolved: ${u}`);
  const text = listText(crates, {header: listHeader + '\n'});
  readList(text);
  const out = option(args, '--out');
  if (out) fs.writeFileSync(out, text); else process.stdout.write(text);
  const held = Object.values(crates).filter(v => typeof v !== 'string');
  console.error(`${components.length} components, ${Object.keys(crates).length} crates, ${held.length} with held lines`);
  return unresolved.length ? 1 : 0;
}

// lock --list <crates.toml> --base <main's crates.toml> --lock <Cargo.lock> [--index <sparse URL>]:
// the lock moved as the list moved since the base, checksums read from the sparse index (the home
// mirror's, as anvil's cargo reads it). Exits 1 saying why when a moved version isn't there.
async function lockCommand(args) {
  const list = readList(fs.readFileSync(option(args, '--list'), 'utf8'));
  const base = readList(fs.readFileSync(option(args, '--base'), 'utf8'));
  const file = option(args, '--lock');
  const moves = listMoves(base, list);
  if (!moves.length) { console.log('the list moves no crate\'s version: the lock stays'); return 0; }
  const root = (option(args, '--index') || 'https://index.crates.io/').replace(/^sparse\+/, '').replace(/\/?$/, '/');
  const sums = new Map();
  for (const {crate, to} of moves) {
    const response = await fetch(root + indexPath(crate), {signal: AbortSignal.timeout(30000)});
    if (!response.ok) throw new Error(`${crate}: the crates index answered HTTP ${response.status}`);
    for (const row of (await response.text()).split('\n').filter(Boolean).map(l => JSON.parse(l))) sums.set(`${row.name} ${row.vers}`, row.cksum);
  }
  const {text, made} = moveLock(fs.readFileSync(file, 'utf8'), moves, (crate, version) => sums.get(`${crate} ${version}`));
  fs.writeFileSync(file, text);
  console.log(`the lock moved: ${made.map(m => `${m.crate} ${m.from} -> ${m.to}`).join(', ') || 'none of the moved crates is in it'}`);
  return 0;
}

export async function main(argv) {
  const [command, ...args] = argv;
  const commands = {inject: injectCommand, cargo: cargoCommand, survey: surveyCommand, lock: lockCommand};
  if (!commands[command]) {
    console.error('usage: crates.mjs inject <dir> [--repo owner/name] [--list file] [--next]\n       crates.mjs cargo [--next] [--list file] -- <cargo args>\n       crates.mjs survey --lock <Cargo.lock> --repos <folder> [--out file]\n       crates.mjs lock --list <file> --base <file> --lock <Cargo.lock> [--index <sparse URL>]');
    return 2;
  }
  return commands[command](args);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => process.exit(code), error => { console.error(`crates: ${error.message}`); process.exit(1); });
}
