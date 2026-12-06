import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {capture, hash, kept} from '../lib.mjs';

export function targetDirectory(root, toolchain, job) {
  if (![toolchain, job].every(v => /^[\w.+-]+$/.test(v))) throw new Error('invalid Cargo cache key');
  const dir = path.join(root, toolchain, job);
  fs.mkdirSync(dir, {recursive: true});
  for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.name === toolchain) continue;
    const old = path.resolve(root, entry.name);
    if (path.dirname(old) !== path.resolve(root)) throw new Error('Cargo cleanup escaped its repository');
    try {
      if (process.platform === 'linux') {
        const result = spawnSync('flock', ['-n', '-x', `${old}.lock`, process.execPath, '-e',
          'require("node:fs").rmSync(process.argv[1], {recursive:true,force:true})', old], {stdio:'inherit'});
        if (result.error) throw result.error;
        if (result.status !== 0) console.log(`Cargo cache still in use: ${entry.name}`);
        continue;
      }
      const removing = old.endsWith('.removing') ? old : `${old}.removing`;
      if (old !== removing) fs.renameSync(old, removing);
      fs.rmSync(removing, {recursive: true});
    } catch (error) { console.log(`Cargo cache still in use: ${entry.name} (${error.code})`); }
  }
  return dir;
}
// A job's build folder serves one run at a time. Cargo's lock covers a build, not reading its
// outputs after (rustdoc links the .rlibs there), so a run of the same job that overlaps it, from
// another pull request or a matrix entry, takes the next free copy, `<job>.2`, `<job>.3` and on,
// rather than waiting or reading a library another build is replacing (PIPT-91). The first
// copy is the job's usual folder, so a run with no overlap keeps its cache.
const busy = 75; // flock's exit code when another run holds the copy
export const copyName = (key, n) => n === 1 ? key : `${key}.${n}`;
const alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return true; // a claim still being written
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};
// Where jobs run as processes on the host (the Windows runner), a copy is claimed by creating
// `<copy>.claim` holding this process's id, removed when the process ends. A claim whose process
// is gone is renamed away first, so of two runs taking it over only one creates the new claim.
export function claimCopy(dir, key) {
  fs.mkdirSync(dir, {recursive: true});
  for (let n = 1; ; n++) {
    const copy = copyName(key, n), file = path.join(dir, `${copy}.claim`);
    try { fs.writeFileSync(file, String(process.pid), {flag: 'wx'}); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = Number(fs.readFileSync(file, 'utf8')); } catch (read) { if (read.code === 'ENOENT') { n--; continue; } throw read; }
      if (alive(owner)) continue;
      try { fs.renameSync(file, `${file}.${process.pid}.gone`); fs.rmSync(`${file}.${process.pid}.gone`); }
      catch (taken) { if (taken.code !== 'ENOENT') throw taken; }
      n--; continue;
    }
    process.on('exit', () => {
      try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.rmSync(file); } catch { /* already gone */ }
    });
    return copy;
  }
}
// Cargo's home kept for one build folder copy (a repository's job's copy), for a build that mustn't
// use the runner's own (anvil's prebuild, whose plan holds crates at predicted tags:
// release/group.mjs). Cargo's record of whether a crate is up to date names the crate's source
// under its home, so a home made new for each run recompiled every third-party crate every time
// (ORD-42). Kept per copy, it is held by the copy's claim or lock, so no two runs share it at once.
// It sits at <cache root>/cargo-home/<12 hex of repository and copy>, not inside the copy's own
// folder: cargo's git checkouts under a home that deep pass Windows' 260-character limit
// ("path too long", read 2026-12-05 on upstairspc). It reads the registry as the runner's home
// does: that home's config.toml, written when it differs.
export function cargoHomeFor(repo, copy, env = process.env) {
  const home = kept(`cargo-home/${hash(`${repo}/${copy}`).slice(0, 12)}`);
  const config = path.join(env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'config.toml'), own = path.join(home, 'config.toml');
  if (fs.existsSync(config)) {
    const text = fs.readFileSync(config);
    if (!fs.existsSync(own) || !fs.readFileSync(own).equals(text)) fs.writeFileSync(own, text);
  } else fs.rmSync(own, {force: true});
  return home;
}
export function cargoCache(job, toolchain = capture('rustc', ['--version']).replace(/[^\w.+-]/g, '-')) {
  const repo = (process.env.GITHUB_REPOSITORY || path.basename(process.cwd())).replace(/[^\w.-]/g, '-');
  const root = kept(`cargo-target/${repo}`);
  const key = process.env.GITHUB_JOB ? `${process.env.GITHUB_JOB}-${process.platform}` : job;
  if (process.platform === 'linux' && process.env.CI_CARGO_LOCKED !== '1') {
    // Runs on Linux are in containers, so a copy is held with flock, whose lock ends with the run:
    // shared on the toolchain (the cleanup above leaves it) and exclusive on the copy.
    targetDirectory(root, toolchain, key);
    for (let n = 1; ; n++) {
      const copy = copyName(key, n);
      const result = spawnSync('flock', ['-n', '-s', path.join(root, `${toolchain}.lock`),
        'flock', '-n', '-E', String(busy), '-x', path.join(root, toolchain, `${copy}.lock`), process.execPath, ...process.argv.slice(1)],
        {stdio: 'inherit', env: {...process.env, CI_CARGO_LOCKED: '1', CI_CARGO_COPY: copy}});
      if (result.error) throw result.error;
      if (result.status !== busy) process.exit(result.status ?? 1);
      console.log(`Cargo cache ${copy} is in use by another run; taking the next copy`);
    }
  }
  const copy = process.env.CI_CARGO_COPY || (process.platform === 'linux' ? key : claimCopy(path.join(root, toolchain), key));
  const shared = targetDirectory(root, toolchain, copy);
  if (process.env.CI_CARGO_HOME_BESIDE === '1') process.env.CARGO_HOME = cargoHomeFor(repo, copy);
  // In CI the binaries and their dependency lists come out into this job's own temporary folder;
  // the compiled crates stay in the kept copy (Cargo's build-dir).
  if (process.env.RUNNER_TEMP) {
    process.env.CARGO_BUILD_BUILD_DIR = shared;
    process.env.CARGO_TARGET_DIR = path.join(process.env.RUNNER_TEMP, 'cargo-target');
  } else process.env.CARGO_TARGET_DIR = shared;
}
