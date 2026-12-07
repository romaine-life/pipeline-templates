import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {boundCopies, buildConfig, cargoHomeFor, cfgMatches, tomlEntries, claimCopy, execArgs, execHome, execRecorded, freeFloor, homeUsable, lockPackages, memberClones, recordedHome, removeCopy, seedCopy, seedDonors, sweepCopy, targetDirectory, testCopy, unitFolders} from '../rust/cache.mjs';
import {cacheRoot} from '../lib.mjs';
import {endStray, strayBuild} from './stray-build.mjs';
const day = 24 * 3600 * 1000;
const makeCopy = (root, repo, copy, usedAt) => {
  const dir = path.join(root, repo, '1.100.0', copy);
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'compiled'), 'kept');
  fs.writeFileSync(`${dir}.used`, '');
  fs.utimesSync(`${dir}.used`, usedAt / 1000, usedAt / 1000);
  return dir;
};
// Nothing bounded the build folders, and local checks made one per worktree: 479 GB filled
// nelsonpc's D: (ORD-46).
test('a build folder copy unused for two weeks is removed, unless a run holds it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-bound-')), now = Date.now();
  let holder;
  try {
    const old = makeCopy(root, 'a-old', 'test', now - 15 * day);
    const recent = makeCopy(root, 'a-recent', 'test', now - day);
    const held = makeCopy(root, 'a-held', 'test', now - 30 * day);
    if (process.platform === 'linux') {
      holder = spawn('flock', ['-x', `${held}.lock`, process.execPath, '-e', 'process.stdout.write("locked"); process.stdin.resume()'], {stdio: ['pipe', 'pipe', 'inherit']});
      await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('error', reject); });
    } else fs.writeFileSync(`${held}.claim`, String(process.pid));
    boundCopies(root, {now, space: () => freeFloor});
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(path.join(root, 'a-old')), false, 'an emptied repository folder goes too');
    assert.ok(fs.existsSync(recent));
    assert.ok(fs.existsSync(held));
  } finally {
    if (holder) { const exit = new Promise(resolve => holder.once('exit', resolve)); holder.stdin.end(); await exit; }
    fs.rmSync(root, {recursive: true, force: true});
  }
});
test('with under 50 GB free, the least recently used copies go until it has, whatever the drive size', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-space-')), now = Date.now();
  try {
    const oldest = makeCopy(root, 'r', 'test', now - 3 * day);
    const middle = makeCopy(root, 'r', 'release', now - 2 * day);
    const newest = makeCopy(root, 's', 'test', now - day);
    let free = freeFloor - 2 ** 30;
    // The order and the stop are what's tested here, so each removal is a plain delete: a real one
    // can be refused by Windows for a folder made a moment ago, which a held-copy test covers.
    const remove = ({dir}) => { fs.rmSync(dir, {recursive: true}); return true; };
    boundCopies(root, {now, remove, space: () => (free += 2 ** 30) - 2 ** 30}); // 49 GB, then 50: one removal frees enough
    assert.equal(fs.existsSync(oldest), false);
    assert.ok(fs.existsSync(middle));
    assert.ok(fs.existsSync(newest));
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
// A check in a worktree, whose folder is named for its branch, builds in the repository's folder.
test("a check outside CI builds in its repository's folder, named from the git remote", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-repo-'));
  try {
    const worktree = path.join(root, 'ATT-117-stat');
    fs.mkdirSync(worktree);
    spawnSync('git', ['init', '-q'], {cwd: worktree});
    spawnSync('git', ['remote', 'add', 'origin', 'https://forgejo.example/romaine-life/at-terminal.git'], {cwd: worktree});
    const script = path.join(root, 'job.mjs');
    fs.writeFileSync(script, `import {cargoCache} from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../rust/cache.mjs')).href)};
cargoCache('test', '1.100.0');
process.stdout.write(process.env.CARGO_TARGET_DIR);
`);
    const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache')};
    for (const name of ['CI_CARGO_LOCKED', 'CI_CARGO_COPY', 'GITHUB_JOB', 'GITHUB_REPOSITORY', 'CI_REPOSITORY', 'RUNNER_TEMP']) delete env[name];
    const run = spawnSync(process.execPath, [script], {cwd: worktree, env, encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, path.join(root, 'cache', 'cargo-target', 'romaine-life-at-terminal', '1.100.0', 'test'));
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
// The group test's job is rust-windows or rust-linux, so it names its copy itself: its
// repository's pull-request test copy (PIPT-113).
test("a caller's own key names its copy in place of the job's", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-key-'));
  try {
    const script = path.join(root, 'job.mjs');
    fs.writeFileSync(script, `import {cargoCache} from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../rust/cache.mjs')).href)};
cargoCache('test-windows', '1.100.0', 'check-test-windows-win32');
process.stdout.write(process.env.CARGO_BUILD_BUILD_DIR);
`);
    const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache'), RUNNER_TEMP: path.join(root, 'temp'), GITHUB_JOB: 'rust-windows', GITHUB_REPOSITORY: 'ordos/ordos'};
    for (const name of ['CI_CARGO_LOCKED', 'CI_CARGO_COPY', 'CI_REPOSITORY']) delete env[name];
    const run = spawnSync(process.execPath, [script], {cwd: root, env, encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, path.join(root, 'cache', 'cargo-target', 'ordos-ordos', '1.100.0', 'check-test-windows-win32'));
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
test("the group test's copy is the one the rust suite's test jobs name", () => {
  const ci = fs.readFileSync(path.join(import.meta.dirname, '../rust/ci.yml'), 'utf8');
  for (const platform of ['linux', 'windows']) assert.match(ci, new RegExp(`^  check-test-${platform}:\\r?$`, 'm'));
  assert.match(fs.readFileSync(path.join(import.meta.dirname, '../rust/group.mjs'), 'utf8'), /cargoCache\(`group-\$\{platform\}`, undefined, `check-test-\$\{platform\}-\$\{process\.platform\}`\)/);
});
test('Cargo reuses each job folder and removes the old toolchain only', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-cache-'));
  try {
    const dir = targetDirectory(root, '1.100.0', 'test-windows');
    fs.writeFileSync(path.join(dir, 'compiled'), 'kept');
    assert.equal(targetDirectory(root,'1.100.0','test-windows'), dir);
    assert.ok(fs.existsSync(path.join(dir,'compiled')));
    const build = targetDirectory(root,'1.100.0','release-windows');
    assert.notEqual(build, dir);
    const next = targetDirectory(root,'1.101.0','test-windows');
    assert.ok(fs.existsSync(next));
    assert.equal(fs.existsSync(dir), false);
    assert.throws(() => targetDirectory(root, '../outside', 'test'), /invalid/);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
test('Linux cleanup leaves a toolchain whose build holds its shared lock', {skip:process.platform!=='linux'}, async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cargo-lock-'));
  const dir=targetDirectory(root,'1.100.0','test');
  const child=spawn('flock',['-s',path.join(root,'1.100.0.lock'),process.execPath,'-e','process.stdout.write("locked"); process.stdin.resume()'],{stdio:['pipe','pipe','inherit']});
  try {
    await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('error',reject);});
    targetDirectory(root,'1.101.0','test');
    assert.ok(fs.existsSync(dir));
  } finally {
    const exit=new Promise(resolve=>child.once('exit',resolve));
    child.stdin.end(); await exit;
    fs.rmSync(root,{recursive:true,force:true});
  }
});
test('a claimed copy goes to the next run, and a claim whose run is gone is taken over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-claim-'));
  try {
    assert.equal(claimCopy(dir, 'test'), 'test');
    assert.equal(claimCopy(dir, 'test'), 'test.2');
    const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout;
    fs.writeFileSync(path.join(dir, 'test.3.claim'), gone);
    assert.equal(claimCopy(dir, 'test'), 'test.3');
    assert.equal(fs.readFileSync(path.join(dir, 'test.3.claim'), 'utf8'), String(process.pid));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
// A prebuild's own Cargo home (release/group.mjs) is one on the PC, at a short path, reading the
// registry as the runner's home does (ORD-42), the same for every repository and copy.
test("the prebuilds' Cargo home takes the runner's config, and keeps what it holds", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-home-')), saved = process.env.CI_CACHE_ROOT;
  process.env.CI_CACHE_ROOT = path.join(root, 'cache');
  try {
    const runner = path.join(root, 'runner');
    fs.mkdirSync(runner);
    fs.writeFileSync(path.join(runner, 'config.toml'), '[source.crates-io]\nreplace-with = "home"\n');
    const home = cargoHomeFor({CARGO_HOME: runner});
    assert.equal(path.relative(process.env.CI_CACHE_ROOT, home), path.join('cargo-home', 'plans'));
    assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), '[source.crates-io]\nreplace-with = "home"\n');
    fs.mkdirSync(path.join(home, 'registry'));
    fs.writeFileSync(path.join(runner, 'config.toml'), '# changed\n');
    assert.equal(cargoHomeFor({CARGO_HOME: runner}), home);
    assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), '# changed\n');
    assert.ok(fs.existsSync(path.join(home, 'registry')), 'what the home holds stays for the next run');
  } finally {
    if (saved === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved;
    fs.rmSync(root, {recursive: true, force: true});
  }
});
// Two runs of one job that overlap build in different copies; the copy is free again once its run
// ends (PIPT-91). Each run is a real process through cargoCache, flock on Linux, a claim elsewhere.
// Both find the PC's one prebuild Cargo home, so a crate's source path is the same in each.
test('overlapping runs of one job get separate build folders', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-overlap-'));
  const script = path.join(root, 'job.mjs');
  fs.writeFileSync(script, `import {cargoCache} from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../rust/cache.mjs')).href)};
cargoCache('test', '1.100.0');
process.stdout.write(process.env.CARGO_BUILD_BUILD_DIR + '|' + process.env.CARGO_HOME + String.fromCharCode(10));
process.stdin.resume();
`);
  const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache'), RUNNER_TEMP: path.join(root, 'temp'), GITHUB_REPOSITORY: 'test/probe', CI_CARGO_HOME_BESIDE: '1'};
  for (const name of ['CI_CARGO_LOCKED', 'CI_CARGO_COPY', 'GITHUB_JOB']) delete env[name];
  const runs = [];
  const start = async () => {
    const child = spawn(process.execPath, [script], {env, stdio: ['pipe', 'pipe', 'inherit']});
    runs.push(child);
    const folder = await new Promise((resolve, reject) => {
      let text = '';
      // The folder is the line under the cache root; a run that found a copy taken says so first.
      const cache = path.join(root, 'cache');
      child.stdout.on('data', data => {
        text += data;
        const folder = text.split('\n').slice(0, -1).find(line => line.startsWith(cache));
        if (folder) resolve(folder.trim());
      });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`run exited ${code} before reporting its folder`)));
    });
    const [build, home] = folder.split('|');
    return {child, folder: build, home};
  };
  const end = async child => { const exit = new Promise(resolve => child.once('exit', resolve)); child.stdin.end(); assert.equal(await exit, 0); };
  try {
    const first = await start(), second = await start();
    assert.notEqual(first.folder, second.folder);
    assert.equal(path.basename(first.folder), 'test');
    assert.equal(path.basename(second.folder), 'test.2');
    assert.equal(first.home, second.home);
    assert.equal(first.home, path.join(root, 'cache', 'cargo-home', 'plans'));
    await end(first.child);
    const third = await start();
    assert.equal(third.folder, first.folder);
    assert.equal(third.home, first.home);
    await end(second.child); await end(third.child);
  } finally {
    for (const child of runs) if (child.exitCode === null) child.kill();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

// A new copy starts from the warm copy holding most of its lock's crates, built with the same
// CARGO_HOME, units and timestamps intact; one that holds units is left alone.
test('an empty copy is seeded from the best warm copy of its job', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-seed-')), tc = '1.100.0', home = path.join(root, 'home');
  const unit = (repo, copy, crate) => {
    const dir = path.join(root, repo, tc, copy, 'debug', 'build', crate, 'aaaaaaaaaaaaaaaa');
    fs.mkdirSync(path.join(dir, 'out'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'fingerprint'), crate);
    fs.utimesSync(path.join(dir, 'fingerprint'), 1e9, 1e9);
  };
  try {
    for (const crate of ['serde', 'itoa', 'tokio']) unit('ordos-launcher', 'build-win32', crate);
    unit('ix-ix', 'build-win32', 'serde');
    for (const crate of ['serde', 'itoa', 'tokio', 'bevy']) unit('other', 'build-win32', crate);
    fs.writeFileSync(path.join(root, 'other', tc, 'build-win32.cargo-home'), path.join(root, 'elsewhere'));
    unit('ordos-launcher', 'check-test-windows-win32', 'serde');
    fs.writeFileSync(path.join(root, 'ordos-launcher', tc, 'build-win32.crates'), 'Compiling serde 1.0.0\n');
    const dest = path.join(root, 'ix-launcher', tc, 'build-win32'), best = path.join(root, 'ordos-launcher', tc, 'build-win32');
    fs.mkdirSync(dest, {recursive: true});
    // Every donor was built as this build is (the config check has its own test below).
    const config = {rustflags: [], profiles: '{}', repository: null};
    for (const repo of ['ordos-launcher', 'ix-ix', 'other']) fs.writeFileSync(path.join(root, repo, tc, 'build-win32.build-config'), JSON.stringify({...config, repository: null}));
    const packages = new Set(['serde', 'itoa', 'tokio', 'launcher']), args = {root, toolchain: tc, copy: 'build-win32', home, packages, config};
    assert.deepEqual(seedDonors(root, {...args, dest}).map(d => d.donor), [best, path.join(root, 'ix-ix', tc, 'build-win32')], 'its job only, never another CARGO_HOME, most crates first');
    if (process.platform === 'win32') {
      // The best donor held by a live run is waited for, then passed over once the wait runs out.
      fs.writeFileSync(`${best}.claim`, String(process.pid));
      const at = Date.now(), waited = [];
      assert.equal(seedCopy(dest, {...args, wait: 300, log: text => waited.push(text)}), path.join(root, 'ix-ix', tc, 'build-win32'));
      assert.ok(Date.now() - at >= 300, 'it waited for the best donor');
      assert.match(waited.join('\n'), /waiting up to .* for .*ordos-launcher[\s\S]*not seeded from .*ordos-launcher.*in use/);
      fs.rmSync(`${best}.claim`);
      for (const entry of fs.readdirSync(dest)) fs.rmSync(path.join(dest, entry), {recursive: true});
    }
    const said = [];
    assert.equal(seedCopy(dest, {...args, log: text => said.push(text)}), best);
    assert.deepEqual(unitFolders(dest).sort(), ['debug/build/itoa/aaaaaaaaaaaaaaaa', 'debug/build/serde/aaaaaaaaaaaaaaaa', 'debug/build/tokio/aaaaaaaaaaaaaaaa']);
    assert.equal(fs.statSync(path.join(dest, 'debug', 'build', 'itoa', 'aaaaaaaaaaaaaaaa', 'fingerprint')).mtimeMs, 1e12, 'timestamps kept');
    assert.equal(fs.readFileSync(dest + '.crates', 'utf8'), 'Compiling serde 1.0.0\n', "the donor's ledger comes too");
    assert.match(said.at(-1), /seeded from .*ordos-launcher.*: 3 units of 3 crates/);
    assert.equal(seedCopy(dest, {...args, log: () => {}}), null, 'a copy holding units is left alone');
    fs.writeFileSync(path.join(root, 'Cargo.lock'), '[[package]]\r\nname = "serde"\r\nversion = "1.0.0"\r\n\r\n[[package]]\nname = "itoa"\n');
    fs.mkdirSync(path.join(root, 'member'));
    assert.deepEqual([...lockPackages(path.join(root, 'member'))].sort(), ['itoa', 'serde']);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

// A donor counts only when its units were built with the rustflags and profiles the new copy's
// builds use (seed-donors, 2026-12-07): a new romaine-life repository's first copy on upstairspc
// was seeded from ix-ix's, built with the world's rustflags, and every unit compiled again. Among
// those that do, a copy of the same organization comes first; when none does, nothing is seeded.
test("a copy built with other rustflags or profiles is no seed; the same organization's comes first", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-seed-config-')), tc = '1.100.0', home = path.join(root, 'home');
  const world = ['--cfg', 'windows_slim_errors', '-C', 'target-feature=+crt-static'];
  const unit = (repo, crate, rustflags) => {
    const dir = path.join(root, repo, tc, 'check-test-windows-win32', 'debug', 'build', crate, 'aaaaaaaaaaaaaaaa', 'fingerprint');
    fs.mkdirSync(dir, {recursive: true});
    if (rustflags) fs.writeFileSync(path.join(dir, `lib-${crate}.json`), JSON.stringify({rustc: 1, features: '[]', target: 2, profile: 3, path: 4, deps: [], local: [], rustflags, config: 5, compile_kind: 0}));
  };
  const copyOf = repo => path.join(root, repo, tc, 'check-test-windows-win32');
  const repoOf = dir => path.basename(path.dirname(path.dirname(dir)));
  try {
    // ix-ix holds the most crates, built with the world's flags, which only its fingerprints say;
    // its host units (a --target build's build scripts) have none.
    for (const crate of ['proc-macro2', 'quote', 'syn', 'serde', 'tokio']) unit('ix-ix', crate, world);
    unit('ix-ix', 'serde_derive', []);
    // ix-at-tmux's record says the world's flags too.
    for (const crate of ['proc-macro2', 'quote', 'syn', 'serde']) unit('ix-at-tmux', crate, null);
    fs.writeFileSync(`${copyOf('ix-at-tmux')}.build-config`, JSON.stringify({rustflags: world, profiles: '{}', repository: 'ix/at-tmux'}));
    // Built with no flags: another organization's with three crates, romaine-life's own with two
    // (by its fingerprints) and one (by its record), and one with other profile settings.
    for (const crate of ['proc-macro2', 'quote', 'syn']) unit('someone-tool', crate, []);
    for (const crate of ['proc-macro2', 'quote']) unit('romaine-life-pokemon-generator', crate, []);
    unit('romaine-life-terminal-share', 'proc-macro2', null);
    fs.writeFileSync(`${copyOf('romaine-life-terminal-share')}.build-config`, JSON.stringify({rustflags: [], profiles: '{}', repository: 'romaine-life/terminal-share'}));
    for (const crate of ['proc-macro2', 'quote', 'syn', 'serde']) unit('romaine-life-home-hub', crate, null);
    fs.writeFileSync(`${copyOf('romaine-life-home-hub')}.build-config`, JSON.stringify({rustflags: [], profiles: '{"manifest":{"release":{"lto":true}}}', repository: 'romaine-life/home-hub'}));
    const dest = copyOf('romaine-life-avatars');
    fs.mkdirSync(dest, {recursive: true});
    const args = {root, toolchain: tc, copy: 'check-test-windows-win32', home, packages: new Set()};
    const config = {rustflags: [], profiles: '{}', repository: 'romaine-life/avatars'}, passed = [];
    assert.deepEqual(seedDonors(root, {...args, dest, config, passed}).map(d => repoOf(d.donor)),
      ['romaine-life-pokemon-generator', 'romaine-life-terminal-share', 'someone-tool'], 'same flags and profiles only, its own organization first, then most crates');
    assert.deepEqual(passed.map(p => repoOf(p.donor)).sort(), ['ix-at-tmux', 'ix-ix', 'romaine-life-home-hub']);
    assert.match(passed.find(p => p.donor === copyOf('ix-ix')).why, /units were built with rustflags .*crt-static/);
    assert.match(passed.find(p => p.donor === copyOf('romaine-life-home-hub')).why, /other profile settings/);
    const said = [];
    assert.equal(seedCopy(dest, {...args, config, log: text => said.push(text)}), copyOf('romaine-life-pokemon-generator'));
    assert.match(said.join('\n'), /ix-ix.* passed over as a seed/);
    // A world build's new copy takes the world's copies (flags in any order), never one built without them.
    const worldDest = copyOf('ix-launcher');
    fs.mkdirSync(worldDest, {recursive: true});
    assert.deepEqual(seedDonors(root, {...args, dest: worldDest, config: {rustflags: [...world].reverse(), profiles: '{}', repository: 'ix/launcher'}}).map(d => repoOf(d.donor)),
      ['ix-ix', 'ix-at-tmux']);
    // None built as this one is: nothing is seeded, and the log says so.
    const lone = copyOf('elsewhere-lone'), told = [];
    fs.mkdirSync(lone, {recursive: true});
    assert.equal(seedCopy(lone, {...args, config: {rustflags: ['-C', 'opt-level=1'], profiles: '{}', repository: 'elsewhere/lone'}, log: text => told.push(text)}), null);
    assert.deepEqual(unitFolders(lone), []);
    assert.match(told.at(-1), /not seeded: no copy of check-test-windows-win32 on this PC was built with this build's rustflags .*first fill/);
    assert.equal(seedCopy(lone, {...args, config: null, log: () => {}}), null, "a build whose own config couldn't be read takes no seed");
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

// What a build will be built with, as cargo reads it: the configs from its folder up, then
// CARGO_HOME's; a target table over build.rustflags; RUSTFLAGS over both; and the profiles.
test("a build's rustflags and profiles are read as cargo reads them", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-build-config-')), home = path.join(root, 'home'), repo = path.join(root, 'repo'), member = path.join(repo, 'member');
  try {
    fs.mkdirSync(home); fs.mkdirSync(path.join(repo, '.cargo'), {recursive: true}); fs.mkdirSync(member);
    const cfg = new Set(['windows', 'target_os="windows"', 'target_env="msvc"']), target = () => ({triple: 'x86_64-pc-windows-msvc', cfg: () => cfg});
    assert.equal(cfgMatches('cfg(target_os = "windows")', cfg), true);
    assert.equal(cfgMatches('cfg(all(windows, not(target_env = "gnu")))', cfg), true);
    assert.equal(cfgMatches('cfg(any(unix, target_os = "linux"))', cfg), false);
    fs.writeFileSync(path.join(home, 'config.toml'), '[build]\nrustflags = ["-C", "home-flag"]\n');
    const none = buildConfig({cwd: member, env: {}, home, target, repository: 'romaine-life/avatars'});
    assert.deepEqual(none.rustflags, ['-C', 'home-flag'], "CARGO_HOME's config is read too");
    assert.equal(none.repository, 'romaine-life/avatars');
    fs.writeFileSync(path.join(repo, '.cargo', 'config.toml'), `[target.'cfg(target_os = "windows")']\nrustflags = ["--cfg", "windows_slim_errors", "-C", "target-feature=+crt-static"]\n[target.'cfg(unix)']\nrustflags = ["-C", "unix-only"]\n[profile.dev]\ndebug = 0\n`);
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[workspace]\nmembers = ["member"]\n[profile.release]\nlto = true\n');
    fs.writeFileSync(path.join(repo, 'Cargo.lock'), '');
    fs.writeFileSync(path.join(member, 'Cargo.toml'), '[package]\nname = "member"\n');
    const world = buildConfig({cwd: member, env: {CARGO_PROFILE_TEST_BUILD_OVERRIDE_DEBUG: 'true'}, home, target});
    assert.deepEqual(world.rustflags, ['--cfg', 'windows_slim_errors', '-C', 'target-feature=+crt-static'], "a matching target table's flags, over build.rustflags");
    assert.deepEqual(JSON.parse(world.profiles), {config: ['profile.dev.debug="0"'], env: {CARGO_PROFILE_TEST_BUILD_OVERRIDE_DEBUG: 'true'}, manifest: ['profile.release.lto="true"']}, "the workspace's manifest, beside its lock");
    // The world's own config, comments in its array and all.
    assert.deepEqual(tomlEntries(`# a comment
[target.'cfg(target_os = "windows")']
rustflags = [
    "--cfg",
    "windows_slim_errors", # 4 bytes
    # the C runtime
    "-C",
    "target-feature=+crt-static",
]
[profile.release.package."*"]
opt-level = 3
debug = { level = 1, x = "a b" }
[build]
rustflags = '-C x'
`),
      [{path: ['target', 'cfg(target_os = "windows")', 'rustflags'], value: ['--cfg', 'windows_slim_errors', '-C', 'target-feature=+crt-static']},
        {path: ['profile', 'release', 'package', '*', 'opt-level'], value: '3'}, {path: ['profile', 'release', 'package', '*', 'debug'], value: '{level=1,x="a b"}'},
        {path: ['build', 'rustflags'], value: '-C x'}]);
    assert.deepEqual(buildConfig({cwd: member, env: {RUSTFLAGS: '-C  opt-level=1 '}, home, target}).rustflags, ['-C', 'opt-level=1'], 'RUSTFLAGS over every config');
    assert.deepEqual(buildConfig({cwd: member, env: {CARGO_ENCODED_RUSTFLAGS: '-C\x1fopt-level=2', RUSTFLAGS: '-x'}, home, target}).rustflags, ['-C', 'opt-level=2']);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

// The sweep (PIPT-116): a copy keeps the units its last runs of each kind used, within a week.
const unitDir = (root, unit, at) => { const dir = path.join(root, ...unit.split('/')); fs.mkdirSync(path.join(dir, 'out'), {recursive: true}); fs.utimesSync(dir, at / 1000, at / 1000); return dir; };
test('a copy keeps only the units its recent runs used, and anything written during this run', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-sweep-')), now = Date.now(), started = now - 60e3;
  try {
    const copy = path.join(root, 'copy'), old = now - 3600e3;
    const units = ['debug/build/aes/1111111111111111', 'debug/build/aes/2222222222222222', 'debug/build/zip/3333333333333333',
      'x86_64-pc-windows-msvc/release/build/ordos/4444444444444444', 'debug/build/new/5555555555555555', 'debug/build/group/6666666666666666'];
    for (const unit of units.slice(0, 4)) unitDir(copy, unit, old);
    unitDir(copy, units[4], now); // written during this run, by a cargo the recorder didn't see
    unitDir(copy, units[5], old);
    fs.writeFileSync(path.join(copy, 'debug', 'ordos-made'), 'made'); // not a unit: left alone
    assert.deepEqual(unitFolders(copy).sort(), [...units].sort());
    // A group test four days ago used one unit; five pull-request tests since used others.
    const runs = [...Array.from({length: 5}, (_, i) => ({at: now - (i + 2) * 3600e3, kind: 'test-win32', units: [units[1]]})),
      {at: now - 4 * 24 * 3600e3, kind: 'group-windows', units: [units[5]]}, {at: now - 8 * 3600e3, kind: 'test-win32', units: [units[2]]}];
    fs.writeFileSync(`${copy}.uses.json`, JSON.stringify(runs));
    const logged = [];
    sweepCopy(copy, {kind: 'test-win32', started, used: [units[0]], now, log: line => logged.push(line)});
    const left = unitFolders(copy).sort();
    assert.deepEqual(left, [units[0], units[1], units[4], units[5]].sort(), "this run's, the last five test runs', the group test's, and one written now");
    assert.ok(fs.existsSync(path.join(copy, 'debug', 'ordos-made')));
    assert.match(logged.at(-1), /removed 2 of 6 unit folders/);
    const kept = JSON.parse(fs.readFileSync(`${copy}.uses.json`, 'utf8'));
    assert.deepEqual(kept.map(run => run.kind), ['test-win32', 'test-win32', 'test-win32', 'test-win32', 'test-win32', 'group-windows'], 'the oldest test run beyond five is dropped');
    // A week later the group test's units go with its run.
    sweepCopy(copy, {kind: 'test-win32', started: now + 8 * 24 * 3600e3, used: [units[0]], now: now + 8 * 24 * 3600e3, log: () => {}});
    assert.deepEqual(unitFolders(copy).sort(), [units[0]]);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
test('a run that recorded nothing sweeps nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-sweep-'));
  try {
    const copy = path.join(root, 'copy');
    unitDir(copy, 'debug/build/aes/1111111111111111', Date.now() - 3600e3);
    sweepCopy(copy, {kind: 'test-win32', started: Date.now(), used: [], log: () => {}});
    assert.equal(unitFolders(copy).length, 1);
    assert.equal(fs.existsSync(`${copy}.uses.json`), false);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

// PIPT-121: a pull request's check-build and the release's build share the repository's one copy.
test("the release check and the release build name the same copy, whatever their job", () => {
  const build = fs.readFileSync(path.join(import.meta.dirname, '../rust/build.mjs'), 'utf8');
  assert.match(build, /cargoCache\(`release-\$\{process\.platform\}`, undefined, `build-\$\{process\.platform\}`\)/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-release-'));
  try {
    const script = path.join(root, 'job.mjs');
    fs.writeFileSync(script, `import {cargoCache} from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../rust/cache.mjs')).href)};
cargoCache('release-' + process.platform, '1.100.0', 'build-' + process.platform);
process.stdout.write(process.env.CARGO_BUILD_BUILD_DIR || process.env.CARGO_TARGET_DIR);
`);
    const dirs = ['check-build', 'build'].map(job => {
      // Held as a locked run, so the drive's free space can't remove the first copy before the second.
      const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache'), RUNNER_TEMP: path.join(root, 'temp'), GITHUB_JOB: job, GITHUB_REPOSITORY: 'ordos/ordos', CI_CARGO_LOCKED: '1'};
      for (const name of ['CI_CARGO_COPY', 'CI_REPOSITORY']) delete env[name];
      const run = spawnSync(process.execPath, [script], {cwd: root, env, encoding: 'utf8'});
      assert.equal(run.status, 0, run.stderr);
      return run.stdout;
    });
    assert.equal(dirs[0], dirs[1]);
    assert.equal(dirs[0], path.join(root, 'cache', 'cargo-target', 'ordos-ordos', '1.100.0', `build-${process.platform}`));
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

// PIPT-126: a local build uses the PC's one warm copy: the PR test's, claimed as CI claims it.
// The copy's name takes the toolchain from rustc, which a runner with no Rust lacks.
const rustc = spawnSync('rustc', ['--version']).status === 0;
test("a local build runs in the repository's PR test copy, claimed, and exits with its command's status", {skip: !rustc && 'no rustc here'}, () => {
  assert.equal(testCopy('windows'), `check-test-windows-${process.platform}`);
  assert.deepEqual(execArgs(['--', 'cargo', 'test']), {key: testCopy(), allowCold: null, command: ['cargo', 'test']});
  assert.deepEqual(execArgs(['--key', 'build-win32', '--', 'cargo', 'build']), {key: 'build-win32', allowCold: null, command: ['cargo', 'build']});
  for (const bad of [[], ['cargo'], ['--key', '../x', '--', 'cargo'], ['--']]) assert.throws(() => execArgs(bad), /usage/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-exec-'));
  try {
    const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache'), GITHUB_REPOSITORY: 'ordos/ordos', CI_CARGO_LOCKED: '1'};
    for (const name of ['CI_CARGO_COPY', 'CI_REPOSITORY', 'RUNNER_TEMP', 'GITHUB_JOB']) delete env[name];
    const cache = path.join(import.meta.dirname, '../rust/cache.mjs');
    const script = 'process.stdout.write(JSON.stringify([process.env.CARGO_BUILD_BUILD_DIR, process.env.CARGO_TARGET_DIR])); process.exit(7)';
    const run = spawnSync(process.execPath, [cache, 'exec', '--', process.execPath, '-e', script], {cwd: root, env, encoding: 'utf8'});
    assert.equal(run.status, 7, run.stderr);
    const [buildDir, targetDir] = JSON.parse(run.stdout);
    // The compiled crates in the copy, Cargo's build-dir, as CI's builds keep them ...
    assert.match(buildDir, new RegExp(`${testCopy().replace(/[.+-]/g, '\$&')}$`));
    assert.ok(buildDir.startsWith(path.join(root, 'cache', 'cargo-target', 'ordos-ordos')), buildDir);
    // ... and its binaries outside every copy, so nothing reads them as CI's (ORD-97).
    assert.ok(targetDir.startsWith(path.join(root, 'cache', 'cargo-local-out', 'ordos-ordos')), targetDir);
    assert.match(targetDir, new RegExp(`${testCopy().replace(/[.+-]/g, '\$&')}$`));
    // The copy records the CARGO_HOME its builds use, which seeding reads (seedDonors).
    assert.ok(fs.readFileSync(`${buildDir}.cargo-home`, 'utf8').endsWith('.cargo'), 'its CARGO_HOME recorded');
    // A command line through the shell, as the hub's remote-build hands one over.
    const line = `"${process.execPath}" -e "process.exit(5)"`;
    assert.equal(spawnSync(process.execPath, [cache, 'exec', '--shell-env', 'BUILD_LINE'], {cwd: root, env: {...env, BUILD_LINE: line}}).status, 5);
    // The copy's recorded home is the one its builds use, whatever the caller's environment says
    // (the prebuild's home, another CARGO_HOME), and it stays recorded.
    const copy = buildDir, ci = path.join(root, 'ci-home'), other = path.join(root, 'other-home');
    fs.mkdirSync(ci); fs.mkdirSync(other);
    fs.writeFileSync(`${copy}.cargo-home`, ci);
    const seen = 'process.stdout.write(JSON.stringify([process.env.CARGO_HOME, process.env.CI_CARGO_HOME_BESIDE ?? null]))';
    for (const caller of [{CI_CARGO_HOME_BESIDE: '1'}, {CARGO_HOME: other}]) {
      const built = spawnSync(process.execPath, [cache, 'exec', '--', process.execPath, '-e', seen], {cwd: root, env: {...env, ...caller}, encoding: 'utf8'});
      assert.equal(built.status, 0, built.stderr);
      assert.deepEqual(JSON.parse(built.stdout), [ci, null], `the copy's home, not the caller's ${JSON.stringify(caller)}`);
      assert.match(built.stderr, /building with .*'s CARGO_HOME .*ci-home.*, not /);
      assert.equal(fs.readFileSync(`${copy}.cargo-home`, 'utf8'), ci);
    }
    // A recorded home that can't be used here refuses the build, naming both homes; the command
    // never runs and the record is left.
    const gone = path.join(root, 'gone-home');
    fs.writeFileSync(`${copy}.cargo-home`, gone);
    const refused = spawnSync(process.execPath, [cache, 'exec', '--', process.execPath, '-e', 'process.stdout.write("ran")'], {cwd: root, env: {...env, CARGO_HOME: other}, encoding: 'utf8'});
    assert.equal(refused.status, 4, refused.stderr);
    assert.equal(refused.stdout, '');
    assert.ok(refused.stderr.includes(`CARGO_HOME ${gone}, as its last run recorded, which is missing here`), refused.stderr);
    assert.ok(refused.stderr.includes(`would have used ${path.resolve(other)}`), refused.stderr);
    assert.equal(fs.readFileSync(`${copy}.cargo-home`, 'utf8'), gone);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

// exec's home (execHome): the copy's record, else the runner's own, never the prebuild's for want
// of one; refused, naming both, when it can't be used.
test("a local build's CARGO_HOME is the one its copy records", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-exec-home-')), copy = path.join(root, 'check-test-windows-win32');
  const ci = path.join(root, 'ci'), mine = path.join(root, 'mine');
  try {
    fs.mkdirSync(ci); fs.mkdirSync(mine);
    assert.equal(recordedHome(copy), null);
    assert.deepEqual(execHome(copy, {CARGO_HOME: mine, CI_CARGO_HOME_BESIDE: '1'}), {home: mine, would: path.join(cacheRoot(), 'cargo-home', 'plans')}, 'no record: the runner home');
    fs.writeFileSync(`${copy}.cargo-home`, `${ci}\n`);
    assert.deepEqual(execHome(copy, {CARGO_HOME: mine}), {home: ci, would: mine});
    assert.equal(execHome(copy, {CI_CARGO_HOME_BESIDE: '1'}).home, ci);
    assert.throws(() => execHome(copy, {CARGO_HOME: mine}, () => 'not writable (EPERM)'),
      error => error.code === 'COPY_HOME' && error.message.includes(`CARGO_HOME ${ci}, as its last run recorded, which is not writable (EPERM) here`) && error.message.includes(`would have used ${mine}`));
    assert.equal(homeUsable(ci), null);
    assert.equal(homeUsable(path.join(root, 'none')), 'missing');
    assert.deepEqual(fs.readdirSync(ci), [], 'the probe is removed');
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('exec takes a command line from an environment variable, run through the shell as written', () => {
  assert.deepEqual(execArgs(['--shell-env', 'CMD'], {CMD: 'cargo test & echo "x"'}), {key: testCopy(), allowCold: null, command: {shell: 'cargo test & echo "x"'}});
  assert.throws(() => execArgs(['--shell-env', 'CMD'], {}), /usage/);
  assert.throws(() => execArgs(['--shell-env', 'CMD', '--', 'cargo'], {CMD: 'x'}), /usage/);
});

// The hub's remote-build carries rust/cache.mjs and the files it imports to a build PC, with no
// node_modules there: so they import only node's own modules and each other (PIPT-127).
test('rust/cache.mjs and everything it imports need no package', () => {
  const seen = new Set(), todo = [path.join(import.meta.dirname, '../rust/cache.mjs')];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, spec] of fs.readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
      if (spec.startsWith('node:')) continue;
      assert.ok(spec.startsWith('.'), `${path.basename(file)} imports the package ${spec}`);
      todo.push(path.resolve(path.dirname(file), spec));
    }
  }
  assert.deepEqual([...seen].map(file => path.relative(path.join(import.meta.dirname, '../..'), file).split(path.sep).join('/')).sort(),
    ['actions/waiting-fetch.js', 'suites/lib.mjs', 'suites/progress.mjs', 'suites/rust/cache.mjs', 'suites/rust/cold.mjs', 'suites/rust/measure.mjs', 'suites/rust/units.mjs']);
});

// PIPT-132: a build that would read a Cargo config above its checkout is refused before any copy
// is claimed or seeded for it.
test('exec refuses a build in a worktree nested under a checkout with its own Cargo config, claiming nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-exec-outer-'));
  try {
    const worktree = path.join(root, 'checkout', '.claude', 'worktrees', 'branch');
    fs.mkdirSync(path.join(root, 'checkout', '.cargo'), {recursive: true});
    fs.mkdirSync(worktree, {recursive: true});
    fs.writeFileSync(path.join(root, 'checkout', '.cargo', 'config.toml'), '');
    assert.equal(spawnSync('git', ['init', '-q', worktree]).status, 0);
    const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache'), GITHUB_REPOSITORY: 'ix/ix', CI_CARGO_LOCKED: '1'};
    const cache = path.join(import.meta.dirname, '../rust/cache.mjs');
    const run = spawnSync(process.execPath, [cache, 'exec', '--', process.execPath, '-e', 'process.stdout.write("ran")'], {cwd: worktree, env, encoding: 'utf8'});
    assert.equal(run.status, 3, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /refused before building: .*checkout[\\/]\.cargo[\\/]config\.toml\b.*above its checkout/);
    assert.equal(fs.existsSync(path.join(root, 'cache', 'cargo-target')), false, 'no copy claimed or made');
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

// PIPT-132: exec records the units a cargo build used, as CI's suites do, so its run sweeps the copy.
test("exec runs a cargo build with cargo's messages going to the run's record; anything else runs as written", () => {
  const env = {CI_CARGO_USES: 'record', CARGO_BUILD_BUILD_DIR: 'copy'};
  const recorded = execRecorded(['cargo', 'test', '-j', '8', '--no-run'], env);
  assert.deepEqual(recorded.command, ['cargo', 'test', '--message-format=json-render-diagnostics', '-j', '8', '--no-run']);
  assert.equal(typeof recorded.stdout.write, 'function');
  const exe = path.join('C:', 'x', 'cargo.exe');
  assert.deepEqual(execRecorded([exe, 'build'], env).command, [exe, 'build', '--message-format=json-render-diagnostics']);
  for (const command of [['cargo', 'metadata'], ['node', 'x.mjs'], {shell: 'cargo test'}]) assert.deepEqual(execRecorded(command, env), {command, stdout: null});
  assert.deepEqual(execRecorded(['cargo', 'test'], {}), {command: ['cargo', 'test'], stdout: null}, 'outside a claimed copy nothing is recorded');
});

// 2026-12-07 05:24, upstairspc: a build cold.mjs killed left its linker running, holding exec's
// pipe, and exec sat on ix/ix's build-win32 copy for 40 minutes until something ended it.
test('exec exits with the refusal and releases its copy the moment a build is killed, whatever it left running', {skip: !rustc && 'no rustc here'}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-exec-stray-'));
  const {command, pid} = strayBuild(root);
  try {
    const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache'), GITHUB_REPOSITORY: 'ordos/ordos', CI_CARGO_LOCKED: '1'};
    for (const name of ['CI_CARGO_COPY', 'CI_REPOSITORY', 'RUNNER_TEMP', 'GITHUB_JOB', 'CI_ALLOW_COLD']) delete env[name];
    const cache = path.join(import.meta.dirname, '../rust/cache.mjs'), started = Date.now();
    const exec = spawn(process.execPath, [cache, 'exec', '--', ...command], {cwd: root, env, stdio: ['ignore', 'ignore', 'pipe']});
    let said = '';
    exec.stderr.setEncoding('utf8').on('data', chunk => { said += chunk; });
    const status = await new Promise(resolve => exec.on('exit', resolve));
    assert.equal(status, 3, said);
    assert.ok(Date.now() - started < 30000, `exited in ${Date.now() - started} ms, not when the stray did`);
    assert.match(said, /refused a cold build: serde/);
    const claims = fs.readdirSync(path.join(root, 'cache', 'cargo-target'), {recursive: true}).filter(file => file.endsWith('.claim'));
    assert.deepEqual(claims, [], 'the copy is released');
  } finally { endStray(pid); fs.rmSync(root, {recursive: true, force: true, maxRetries: 5}); }
});

// PIPT-135: a copy's member clones are its own, one folder per copy, and go when the copy goes.
test("each copy has its own member clones, which go with the copy and with its toolchain", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-members-')), saved = process.env.CI_CACHE_ROOT;
  process.env.CI_CACHE_ROOT = path.join(tmp, 'cache');
  try {
    const first = memberClones('ix-ix', '1.100.0', 'check-test-windows-win32'), second = memberClones('ix-ix', '1.100.0', 'check-test-windows-win32.2');
    assert.notEqual(first, second, 'an overflow copy has its own');
    assert.notEqual(memberClones('ix-ix', '1.101.0', 'check-test-windows-win32'), first);
    assert.equal(memberClones('ix-ix', '1.100.0', 'check-test-windows-win32.removing'), first, 'a copy being removed names the same clones');
    assert.ok(first.length - path.join(tmp, 'cache').length <= 'cargo-members'.length + 14, 'a short path: a deep member file must stay under 260 characters');
    const root = path.join(tmp, 'cache', 'cargo-target');
    for (const copy of ['check-test-windows-win32', 'check-test-windows-win32.2']) {
      fs.mkdirSync(path.join(root, 'ix-ix', '1.100.0', copy), {recursive: true});
      fs.mkdirSync(path.join(memberClones('ix-ix', '1.100.0', copy), '_group', 'ix', 'roles'), {recursive: true});
    }
    assert.ok(removeCopy({repo: 'ix-ix', dir: path.join(root, 'ix-ix', '1.100.0', 'check-test-windows-win32.2'), copy: 'check-test-windows-win32.2'}));
    assert.equal(fs.existsSync(second), false);
    assert.ok(fs.existsSync(first), "another copy's clones stay");
    targetDirectory(path.join(root, 'ix-ix'), '1.101.0', 'check-test-windows-win32');
    assert.equal(fs.existsSync(first), false, "an old toolchain's copies' clones go with it");
  } finally {
    if (saved === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved;
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
test("the copy a run holds names its member clones", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-members-held-'));
  try {
    const script = path.join(root, 'job.mjs');
    fs.writeFileSync(script, `import {cargoCache} from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../rust/cache.mjs')).href)};
process.stdout.write(JSON.stringify(cargoCache('group-windows', '1.100.0', 'check-test-windows-win32')) + '\\n');
`);
    const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache'), RUNNER_TEMP: path.join(root, 'temp'), GITHUB_JOB: 'rust-windows', GITHUB_REPOSITORY: 'ix/ix', CI_ALLOW_COLD: 'test'};
    for (const name of ['CI_CARGO_LOCKED', 'CI_CARGO_COPY', 'CI_REPOSITORY']) delete env[name];
    const run = spawnSync(process.execPath, [script], {cwd: root, env, encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    const held = JSON.parse(run.stdout.split('\n')[0]);
    assert.equal(held.dir, path.join(root, 'cache', 'cargo-target', 'ix-ix', '1.100.0', held.copy));
    const saved = process.env.CI_CACHE_ROOT;
    process.env.CI_CACHE_ROOT = path.join(root, 'cache');
    try { assert.equal(held.members, memberClones('ix-ix', '1.100.0', held.copy)); }
    finally { if (saved === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved; }
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
