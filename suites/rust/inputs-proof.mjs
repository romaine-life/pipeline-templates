// The build proves the rust suite's input list (build-inputs.mjs, PIPT-109). A pull request runs
// the Rust tests only when a file in that list changed, so a file the build reads that the list
// misses is one whose change alone would skip them. Cargo records what every crate it compiles
// read, in its dep-info (`<crate>.d`: the sources, every include_str! and include_bytes!, and
// what a proc macro tracks) and in each build script's output (its rerun-if-changed lines). After
// the tests, every file of this repository those records name, from what this run compiled, must
// be an input the scope counted; one that isn't fails the job, naming it, rather than letting a
// later change to it alone pass untested.
import fs from 'node:fs';
import path from 'node:path';
import {tracked} from '../lib.mjs';
import {input} from '../input-patterns.mjs';
import {cargoPackages} from '../build-inputs.mjs';

// The paths a dep-info file names: each line `target: dependency dependency...`, spaces in a path
// escaped as `\ `, comment lines (`# env-dep:`) aside.
export function depInfoPaths(text) {
  const result = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const split = line.search(/:(?:\s|$)/);
    if (split < 0) continue;
    for (const side of [line.slice(0, split), line.slice(split + 1)]) {
      for (const token of side.match(/(?:\\ |[^ \t])+/g) || []) result.add(token.replaceAll('\\ ', ' '));
    }
  }
  return [...result];
}
// The paths a build script's output reruns on.
export const rerunPaths = text => [...text.matchAll(/^cargo::?rerun-if-changed=(.+?)\r?$/gm)].map(match => match[1]);

// A build script's output, in either of Cargo's build folder layouts: build/<package>-<hash>/output,
// or since Cargo 1.100, build/<package>/<hash>/run/stdout; and the package it is of.
const up = (file, n) => n ? up(path.dirname(file), n - 1) : file;
export function scriptOutput(file) {
  const name = path.basename(file);
  if (name === 'output' && path.basename(up(file, 2)) === 'build') return path.basename(up(file, 1)).replace(/-[0-9a-f]{16}$/, '');
  if (name === 'stdout' && path.basename(up(file, 1)) === 'run' && path.basename(up(file, 4)) === 'build') return path.basename(up(file, 3));
  return null;
}
// The records this run wrote under a Cargo folder (its target or build directory): dep-info files
// (deps/<crate>.d, or since Cargo 1.100 build/<package>/<hash>/out/<crate>.d) and build script
// outputs changed since start, which only a compile this run writes.
export function records(root, start) {
  const result = {depInfo: [], outputs: []};
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 8 && !['.fingerprint', 'fingerprint', 'incremental'].includes(entry.name)) walk(file, depth + 1); continue; }
      const kind = entry.name.endsWith('.d') ? 'depInfo' : scriptOutput(file) !== null ? 'outputs' : null;
      if (!kind) continue;
      try { if (fs.statSync(file).mtimeMs >= start) result[kind].push(file); } catch { /* removed meanwhile */ }
    }
  };
  walk(root, 0);
  return result;
}

// Each file of the repository, as git names it, that the records name and the scope's inputs
// (own and found, fingerprints.mjs) don't count, with the record that named it.
export function unlisted({roots, start, own, found, cwd = process.cwd(), files = tracked(), read = file => fs.readFileSync(file, 'utf8')}) {
  const known = new Map(files.map(file => [process.platform === 'win32' ? file.toLowerCase() : file, file]));
  const packages = new Map(cargoPackages(files).map(pkg => [pkg.name, pkg.dir]));
  const local = (named, base = cwd) => {
    const relative = path.relative(cwd, path.resolve(base, named));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return [];
    const name = relative.split(path.sep).join('/');
    const key = process.platform === 'win32' ? name.toLowerCase() : name;
    if (known.has(key)) return [known.get(key)];
    // A folder a build script reruns on is every file in it.
    return [...known].filter(([file]) => file.startsWith(`${key}/`)).map(([, file]) => file);
  };
  const missing = new Map();
  const check = (file, record) => { if (!input(file, 'rust.test', found, own) && !missing.has(file)) missing.set(file, record); };
  for (const root of roots) {
    const {depInfo, outputs} = records(root, start);
    for (const record of depInfo) for (const named of depInfoPaths(read(record))) for (const file of local(named)) check(file, record);
    for (const record of outputs) {
      // A relative rerun-if-changed path is its package's.
      const dir = packages.get(scriptOutput(record));
      for (const named of rerunPaths(read(record))) for (const file of local(named, path.isAbsolute(named) || dir === undefined ? cwd : path.resolve(cwd, dir))) check(file, record);
    }
  }
  return [...missing].map(([file, record]) => ({file, record}));
}

export async function proveInputs({start, cfg, roots = [process.env.CARGO_BUILD_BUILD_DIR, process.env.CARGO_TARGET_DIR].filter(Boolean), log = console.log}) {
  const {found, ownPatterns} = await import('../fingerprints.mjs');
  const files = tracked(), own = ownPatterns('rust.test', cfg, undefined, files), named = await found('rust.test', cfg, undefined, files);
  const missing = unlisted({roots, start, own, found: named, files});
  if (!missing.length) { log('Cargo\'s records of this build name no file outside the rust suite\'s inputs'); return; }
  for (const {file, record} of missing) log(`${file}: read by the build (${record}), but not an input of the rust suite's tests`);
  throw new Error(`the build read ${missing.length} file(s) of this repository that the rust suite's tests don't count as inputs (${missing.map(item => item.file).join(', ')}), so a change to them alone would skip the tests: pipeline-templates' suites/build-inputs.mjs must count them`);
}
