// What a world member's build reads, from Cargo's own record of it in a kept copy (ORD-127, ORD-125
// piece 2; kb ci-builds-only-for-build-inputs: "a check runs only when files its build reads
// changed"). A world batch changes members at new commits, but a commit whose files no build reads
// (a README, CI, docs) changes nothing compiled: the batch tests only a member whose compiled
// inputs changed, and the members reading it; and the release builds only when one did.
//
// Cargo's build-dir (cache.mjs keeps one per job kind) holds, for every unit it built, rustc's
// dep-info: <profile>/build/<package>/<unit hash>/out/<name>-<hash>.d, listing every file the unit
// read, include_str! and include_bytes! included. The unit's kind is its fingerprint's file name
// (fingerprint/lib-<name>, test-lib-<name>, test-integration-test-<name>, bin-<name>,
// build-script-build-script-build, run-build-script-build-script-build). A build script's run is
// judged by Cargo on what it printed (run/stdout): its rerun-if-changed paths, or, when it printed
// no rerun-if-changed and no rerun-if-env-changed, every file of its package.
//
// A member's files appear there as rustc was given them: relative to the workspace that built it
// (ix\logline\rust\src\lib.rs from the members' workspace, whose clones sit at <owner>/<name>), or
// absolute (a clone's own path ends in /<owner>/<name>/). A crates.io crate's or a git checkout's
// path names no owner/name pair, so nothing of it is taken for a member's.
//
// Read per repository: lib, the files a unit others link reads (a library, a proc-macro, a build
// script); own, the files only the member's own test and program units read; whole, the package
// folders a build script reruns on wholly (its package's, or a folder it names); built, whether any
// unit of it was found at all.
import fs from 'node:fs';
import path from 'node:path';
import {depInfoFiles} from './measure.mjs';

// The unit kinds whose output another package links: a change to what they read reaches readers.
const linked = name => /^(lib|build-script-build-script|run-build-script-build-script)-/.test(name);

// A dep-info file's first rule's prerequisites, the files the unit read (the batch measure's parser).
export {depInfoFiles};

// The paths a build script's run said to rerun on (cargo:rerun-if-changed and cargo::), and
// whether it said anything that turns off Cargo's default of rerunning on any file of its package.
export function rerunPaths(text) {
  const paths = [];
  let said = false;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^cargo::?(rerun-if-changed|rerun-if-env-changed)=(.*)$/);
    if (!match) continue;
    said = true;
    if (match[1] === 'rerun-if-changed') paths.push(match[2]);
  }
  return {paths, said};
}

// A path's place in a repository of repos (owner/name, lowercased), as {repo, file}: the file
// '/'-separated from the repository's top. A relative path is the members' workspace's (it starts
// with owner/name); an absolute one holds /owner/name/ (the last such pair, the clone's own). base
// is the package folder a build script's relative path is from.
export function placeIn(file, repos, base = '') {
  let text = file.replace(/\\/g, '/');
  if (base && !path.isAbsolute(file) && !/^[a-zA-Z]:\//.test(text)) text = `${base}/${text}`;
  const parts = text.split('/').filter(part => part && part !== '.');
  const resolved = [];
  for (const part of parts) part === '..' ? resolved.pop() : resolved.push(part);
  const absolute = /^[a-zA-Z]:$/.test(resolved[0] ?? '') || text.startsWith('/');
  for (let i = absolute ? resolved.length - 3 : 0; i >= 0; i--) {
    const repo = `${resolved[i]}/${resolved[i + 1]}`.toLowerCase();
    if (repos.has(repo)) return {repo, file: resolved.slice(i + 2).join('/')};
    if (!absolute) break;
  }
  return null;
}

// The reads of every repository of repos (owner/name) in the build folders profiles (a kept copy's
// <build-dir>/debug/build, and any other), as Map(repo -> {built, lib: Set, own: Set, whole: Set}).
// A folder that isn't there reads nothing.
export function readsOf(profiles, repos, {log = console.log} = {}) {
  const want = new Set([...repos].map(repo => repo.toLowerCase())), reads = new Map([...want].map(repo => [repo, {built: false, lib: new Set(), own: new Set(), whole: new Set()}]));
  const entries = dir => { try { return fs.readdirSync(dir, {withFileTypes: true}); } catch { return []; } };
  const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  let units = 0;
  for (const profile of [profiles].flat()) {
    for (const pkg of entries(profile).filter(entry => entry.isDirectory())) {
      // A package's build script's folder, from its compile's dep-info (it lists build.rs), which its
      // run's relative rerun-if-changed paths are from.
      const scripts = [], runs = [];
      for (const unit of entries(path.join(profile, pkg.name)).filter(entry => entry.isDirectory())) {
        const dir = path.join(profile, pkg.name, unit.name), kinds = entries(path.join(dir, 'fingerprint')).map(entry => entry.name).filter(name => !name.includes('.') && !name.startsWith('dep-') && !name.startsWith('output-') && name !== 'invoked');
        if (!kinds.length) continue;
        units++;
        const lib = kinds.some(linked);
        if (kinds.some(kind => kind.startsWith('run-build-script-'))) { runs.push(read(path.join(dir, 'run', 'stdout'))); continue; }
        for (const dep of entries(path.join(dir, 'out')).filter(entry => entry.isFile() && entry.name.endsWith('.d'))) {
          for (const file of depInfoFiles(read(path.join(dir, 'out', dep.name)))) {
            const at = placeIn(file, want);
            if (!at) continue;
            const r = reads.get(at.repo);
            r.built = true;
            (lib ? r.lib : r.own).add(at.file);
            if (kinds.some(kind => kind.startsWith('build-script-')) && /(^|\/)build\.rs$/.test(at.file)) scripts.push({repo: at.repo, dir: path.posix.dirname(at.file)});
          }
        }
      }
      // A folder named there reruns it on any file under it, as Cargo scans it. An absolute path is
      // placed whoever's script printed it: the world root's (ix/assemble) names every member file it
      // reads, its data folders included, and the root is no member.
      const rerun = at => { if (at) { const r = reads.get(at.repo); r.built = true; r.lib.add(at.file); r.whole.add(at.file); } };
      for (const stdout of runs) {
        const {paths, said} = rerunPaths(stdout);
        for (const file of paths.filter(file => path.isAbsolute(file) || /^[a-zA-Z]:[\\/]/.test(file))) rerun(placeIn(file, want));
        for (const script of scripts) {
          const base = `${script.repo}/${script.dir === '.' ? '' : script.dir}`.replace(/\/$/, '');
          if (!said) { reads.get(script.repo).whole.add(script.dir === '.' ? '' : script.dir); continue; }
          for (const file of paths.filter(file => !path.isAbsolute(file) && !/^[a-zA-Z]:[\\/]/.test(file))) rerun(placeIn(file, want, base));
        }
      }
    }
  }
  log(`dep-info: ${units} units read in ${[profiles].flat().join(', ')}; ${[...reads.values()].filter(r => r.built).length} of ${want.size} changed repositories built there`);
  return reads;
}

// How far a member's change reaches, by what its build reads (r, readsOf's) and the files it
// changed: 'lib' (a file a linked unit reads, a manifest, or a file of a package whose build script
// reruns on any: the member and every member reading it), 'own' (a file only its own tests or
// programs read, or its Cargo.lock, which its tests' dev-dependencies resolve by: the member
// alone), or null (nothing its build reads). A member no unit of the copy was built from, or files
// that couldn't be read (null), reach as far as they can: 'lib'. why names the deciding file.
export function reach(r, files) {
  if (!files) return {level: 'lib', why: 'its changed files couldn\'t be read'};
  if (!r?.built) return {level: 'lib', why: 'nothing of it was built in this copy yet'};
  const within = (file, dir) => dir === '' || file.startsWith(`${dir}/`);
  const libFile = files.find(file => /(^|\/)Cargo\.toml$/.test(file) || r.lib.has(file) || [...r.whole].some(dir => within(file, dir)));
  if (libFile) return {level: 'lib', why: libFile};
  const ownFile = files.find(file => r.own.has(file) || file === 'Cargo.lock');
  if (ownFile) return {level: 'own', why: ownFile};
  return {level: null, why: files.length ? `${files.length} changed file${files.length === 1 ? '' : 's'}, none read by its build (${files.slice(0, 3).join(', ')}${files.length > 3 ? ', ...' : ''})` : 'no file changed'};
}
