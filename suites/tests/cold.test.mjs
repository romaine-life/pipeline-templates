import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {builtCrate, claimOf, coldArgs, coldCrate, heldCrates, outerCargoConfigs, runWatched, unfinishedUnit} from '../rust/cold.mjs';
import {endStray, strayBuild} from './stray-build.mjs';

// PIPT-127: a local build refuses to run cold.
test("cargo's crate lines are read as a registry's, git's, or the workspace's own", () => {
  assert.deepEqual(builtCrate('   Compiling serde v1.0.200'), {own: false, verb: 'Compiling', name: 'serde', version: '1.0.200', source: 'the registry', key: 'serde 1.0.200'});
  assert.equal(builtCrate('    Checking gotime v0.1.8 (https://forgejo.romaine.life/ix/gotime#61f7874c)').key, 'gotime #61f7874');
  assert.equal(builtCrate('\x1b[1m\x1b[32m   Compiling\x1b[0m serde v1.0.200').key, 'serde 1.0.200');
  assert.equal(builtCrate(String.raw`   Compiling ix v0.1.16 (D:\agents\ci\work\x\hostexecutor)`).own, true);
  assert.equal(builtCrate('   Compiling at-tmux v0.1.16 (/workspace/ix/entry)').own, true);
  assert.equal(builtCrate('    Finished `dev` profile in 3s'), null);
});

// A copy as cargo leaves it: a unit folder per crate build, its dep-info naming the sources.
function fakeCopy(units) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-'));
  for (const {pkg, hash, sources, files, envs = [], fingerprint} of units) {
    const out = path.join(dir, 'debug', 'build', pkg, hash, 'out');
    fs.mkdirSync(out, {recursive: true});
    fs.writeFileSync(path.join(out, `${pkg}-${hash}.d`), `${path.join(out, `${pkg}-${hash}.d`)}: ${sources.join(' ')}\n\n${envs.map(env => `# env-dep:${env}\n`).join('')}`);
    for (const file of files) fs.writeFileSync(path.join(out, file), '');
    // Its fingerprint as cargo leaves it: the hash written once the unit is done, emptied while it builds.
    if (fingerprint !== undefined) {
      const prints = path.join(dir, 'debug', 'build', pkg, hash, 'fingerprint'), target = pkg.replace(/-/g, '_');
      fs.mkdirSync(prints);
      for (const [name, text] of [[`lib-${target}`, fingerprint], [`lib-${target}.json`, '{}'], [`dep-lib-${target}`, 'x'], [`output-lib-${target}`, ''], ['invoked.timestamp', '']]) fs.writeFileSync(path.join(prints, name), text);
    }
  }
  return dir;
}

test("what a copy holds is read from its units' dep-info: registry or git, version or commit, CARGO_HOME, compiled or checked", () => {
  const home = String.raw`C:\Users\a\.cargo`;
  const dir = fakeCopy([
    {pkg: 'serde', hash: '1d237cd2fdfded8b', sources: [String.raw`${home}\registry\src\index.crates.io-e45e046c78751bc3\serde-1.0.229\src\lib.rs`], files: ['libserde-1d237cd2fdfded8b.rlib', 'libserde-1d237cd2fdfded8b.rmeta']},
    {pkg: 'windows-sys', hash: '0000000000000001', sources: [String.raw`D:\other\.cargo\registry\src\index-1\windows-sys-0.59.0\src\lib.rs`], files: ['libwindows_sys-0000000000000001.rmeta']},
    {pkg: 'gotime', hash: '08016bd65bb3dfcf', sources: [String.raw`${home}\git\checkouts\gotime-3f2a1b0c9d8e7f6a\61f7874\src\lib.rs`], files: ['libgotime-08016bd65bb3dfcf.rlib']},
    {pkg: 'ix', hash: '0000000000000002', sources: [String.raw`D:\agents\ci\work\x\src\lib.rs`], files: ['libix-0000000000000002.rlib']},
    // An interrupted build's unit: dep-info and an object file, no program.
    {pkg: 'proc-macro2', hash: '2dcd84af9fbf61c9', sources: [String.raw`${home}\registry\src\index-1\proc-macro2-1.0.107\build.rs`], files: ['build_script_build.build_script_build.cfe50175170fe86a-cgu.0.rcgu.o']},
    {pkg: 'quote', hash: '0000000000000003', sources: [String.raw`${home}\registry\src\index-1\quote-1.0.47\build.rs`], files: ['build_script_build-0000000000000003.exe']},
  ]);
  try {
    const held = heldCrates(dir);
    assert.deepEqual([...held.keys()].sort(), ['gotime #61f7874', 'quote 1.0.47', 'serde 1.0.229', 'windows-sys 0.59.0'], 'an unfinished unit is not held');
    assert.deepEqual([...held.get('serde 1.0.229').kinds], ['Compiling']);
    assert.deepEqual([...held.get('serde 1.0.229').homes], [home]);
    assert.deepEqual([...held.get('windows-sys 0.59.0').kinds], ['Checking']);
    assert.equal(claimOf(dir, {CARGO_HOME: home}).units, 6);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('a third-party crate compiling is cold only where the copy should already hold it', () => {
  const home = String.raw`C:\Users\a\.cargo`;
  const held = new Map([['serde 1.0.200', {kinds: new Set(['Compiling']), homes: new Set([home])}]]);
  const claim = {dir: 'copy', units: 40, held, home};
  assert.equal(coldCrate('   Compiling serde v1.0.201', claim), null, 'a new version compiles normally');
  assert.equal(coldCrate(String.raw`   Compiling ix v0.1.16 (C:\w)`, claim), null, "the workspace's own");
  assert.match(coldCrate('   Compiling serde v1.0.200', claim).why, /features, flags or environment/);
  assert.match(coldCrate('   Compiling serde v1.0.200', {...claim, home: String.raw`D:\other\.cargo`}).why, /CARGO_HOME/);
  assert.match(coldCrate('    Checking serde v1.0.200', claim).why, /never only checked/);
  assert.match(coldCrate('   Compiling serde v1.0.201', {...claim, units: 0}).why, /empty/);
});

test('a watched build is killed at its first cold crate, and runs through with --allow-cold', async () => {
  const claim = {dir: 'copy', units: 40, held: new Map([['serde 1.0.200', {kinds: new Set(['Compiling']), homes: new Set(['h'])}]]), home: 'h'};
  // A stand-in for cargo: says it compiles serde, then would run on for a minute.
  const command = [process.execPath, '-e', String.raw`process.stderr.write('   Compiling serde v1.0.200\n'); setTimeout(() => {}, 60000)`];
  const said = [], started = Date.now();
  assert.equal(await runWatched(command, {claim, log: text => said.push(text)}), 3);
  assert.ok(Date.now() - started < 30000, 'killed at once, not after the minute');
  assert.match(said.join(''), /refused a cold build: serde v1\.0\.200 \(the registry\) compiled though .*features, flags or environment/);
  const quick = [process.execPath, '-e', String.raw`process.stderr.write('   Compiling serde v1.0.200\n')`];
  assert.equal(await runWatched(quick, {claim, allowCold: 'first fill', log: () => {}}), 0);
  // A command line through the shell, as the hub's remote-build hands it over.
  const line = `"${process.execPath}" -e "process.exit(7)"`;
  assert.equal(await runWatched({shell: line}, {claim, log: () => {}}), 7);
});

// PIPT-131: a worktree nested in a checkout with its own .cargo config reads both, doubling rustflags.
test('a build that would read a Cargo config above its checkout is refused before it starts, --allow-cold or not', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-outer-'));
  const checkout = path.join(root, 'checkout'), worktree = path.join(checkout, '.claude', 'worktrees', 'branch'), home = path.join(root, 'home', '.cargo');
  for (const dir of [path.join(checkout, '.cargo'), path.join(worktree, '.cargo'), home]) fs.mkdirSync(dir, {recursive: true});
  for (const dir of [checkout, worktree, home]) fs.writeFileSync(path.join(dir, dir === home ? '' : '.cargo', 'config.toml'), '');
  const env = {...process.env, CARGO_HOME: home};
  // Only what this test made counts: the PC's own folders above the temp folder may hold configs.
  const outer = (cwd, top) => outerCargoConfigs(cwd, env, top).filter(file => file.startsWith(root));
  assert.deepEqual(outer(worktree, worktree), [path.join(checkout, '.cargo', 'config.toml')]);
  assert.deepEqual(outer(checkout, checkout), [], "the checkout's own config is CI's too");
  assert.deepEqual(outer(path.join(home, '..', 'x'), path.join(home, '..', 'x')), [], "CARGO_HOME's config is read either way");
  assert.deepEqual(outerCargoConfigs(worktree, env, null), [], 'outside a git checkout nothing is checked');
  // Through git, as a build finds its checkout: a worktree folder that is a repository of its own.
  const git = spawnSync('git', ['init', '-q', worktree]);
  assert.equal(git.status, 0);
  const claim = {dir: 'copy', units: 40, held: new Map(), home};
  const marker = path.join(root, 'ran');
  const command = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`];
  const said = [];
  assert.equal(await runWatched(command, {claim, allowCold: 'first fill', env, cwd: worktree, log: text => said.push(text)}), 3);
  assert.equal(fs.existsSync(marker), false, 'the command never started');
  assert.match(said.join(''), /refused before building: .*checkout[\\/]\.cargo[\\/]config\.toml\b.*above its checkout/);
  assert.equal(await runWatched(command, {claim, env, cwd: checkout, log: () => {}}), 0);
  assert.equal(fs.existsSync(marker), true);
});

test("cold.mjs's arguments: a folder, and a command or the environment variable holding one", () => {
  assert.deepEqual(coldArgs(['--dir', 'c', '--', 'cargo', 'test'], {}), {dir: 'c', allowCold: null, command: ['cargo', 'test']});
  assert.deepEqual(coldArgs(['--dir', 'c', '--shell-env', 'CMD'], {CMD: 'cargo test & echo "x"', CI_ALLOW_COLD: 'fill'}), {dir: 'c', allowCold: 'fill', command: {shell: 'cargo test & echo "x"'}});
  assert.throws(() => coldArgs(['--', 'cargo'], {}));
  assert.throws(() => coldArgs(['--dir', 'c', '--allow-cold', ' ', '--', 'cargo'], {}));
});

// PIPT-132: a watched command's stdout can go to a filter (exec's unit record) instead of the terminal.
test("a watched command's stdout reaches the filter it is given, ended when the command ends", async () => {
  const got = [];
  let ended = false;
  const stdout = {write: chunk => got.push(chunk), end: () => { ended = true; }};
  const command = [process.execPath, '-e', String.raw`process.stdout.write('{"reason":"x"}\n')`];
  assert.equal(await runWatched(command, {claim: {dir: 'copy', units: 0, held: new Map(), home: 'h'}, stdout, log: () => {}}), 0);
  assert.equal(got.join(''), '{"reason":"x"}\n');
  assert.equal(ended, true);
});

// A build cold.mjs killed leaves the unit it was compiling half-written (2026-12-07, upstairspc:
// prompt-links with only its .rmeta and an empty fingerprint); the next build compiles it again,
// which is not cold.
test('a unit a build was compiling when it stopped is not held, so compiling it again is not cold', () => {
  const home = String.raw`C:\Users\a\.cargo`;
  const dir = fakeCopy([
    {pkg: 'prompt-links', hash: '936dea69781f3d17', sources: [String.raw`${home}\git\checkouts\prompt-links-2ff8251236adfd4a\2a78574\src\lib.rs`], files: ['libprompt_links-936dea69781f3d17.rmeta'], fingerprint: ''},
    {pkg: 'gostrings', hash: '0000000000000004', sources: [String.raw`${home}\git\checkouts\gostrings-1\5a5a5a5\src\lib.rs`], files: ['libgostrings-0000000000000004.rlib'], fingerprint: '6c1f9e7a02b4d3c8'},
  ]);
  try {
    assert.equal(unfinishedUnit(path.join(dir, 'debug', 'build', 'prompt-links', '936dea69781f3d17')), true);
    assert.equal(unfinishedUnit(path.join(dir, 'debug', 'build', 'gostrings', '0000000000000004')), false);
    assert.equal(unfinishedUnit(path.join(dir, 'debug', 'build', 'none', '0000000000000005')), false, 'no fingerprint folder: judged by its outputs');
    const claim = claimOf(dir, {CARGO_HOME: home});
    assert.deepEqual([...claim.held.keys()], ['gostrings #5a5a5a5'], 'the half-written unit is not held');
    assert.equal(coldCrate('   Compiling prompt-links v0.1.12 (https://forgejo.romaine.life/ix/prompt-links#2a78574c)', claim), null);
    assert.match(coldCrate('   Compiling gostrings v0.1.0 (https://forgejo.romaine.life/ix/gostrings#5a5a5a5a)', claim, {}).why, /features, flags or environment/, 'a finished unit compiling again still is');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

// prompt-links reads VERSION as it compiles (option_env!), so cargo builds it again whenever a
// build's VERSION differs from the copy's: refused at 2026-12-06 23:45 and 2026-12-07 05:23.
test('a crate compiling again because an environment variable it reads changed is not cold', () => {
  const home = String.raw`C:\Users\a\.cargo`;
  const dir = fakeCopy([{pkg: 'prompt-links', hash: '936dea69781f3d17', sources: [String.raw`${home}\git\checkouts\prompt-links-2ff8251236adfd4a\2a78574\src\lib.rs`],
    files: ['libprompt_links-936dea69781f3d17.rlib'], envs: ['VERSION=v0.1.34', 'CARGO_PKG_VERSION=0.1.12', String.raw`HOME_DIR=C:\\x`, 'UNSET'], fingerprint: 'a1'}]);
  try {
    const claim = claimOf(dir, {CARGO_HOME: home}), line = '   Compiling prompt-links v0.1.12 (https://forgejo.romaine.life/ix/prompt-links#2a78574c)';
    const same = {VERSION: 'v0.1.34', HOME_DIR: String.raw`C:\x`};
    assert.match(coldCrate(line, claim, same).why, /features, flags or environment/, "every variable as the copy built it, cargo's own aside");
    assert.equal(coldCrate(line, claim, {HOME_DIR: same.HOME_DIR}), null, 'VERSION unset');
    assert.equal(coldCrate(line, claim, {...same, VERSION: 'v0.1.35'}), null, 'another VERSION');
    assert.equal(coldCrate(line, claim, {...same, UNSET: '1'}), null, 'one it was built without, now set');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('a killed build whose stray process still holds its output open ends at once, not when the stray does', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-stray-'));
  const {command, pid} = strayBuild(root);
  try {
    const claim = {dir: 'copy', units: 40, held: new Map([['serde 1.0.200', {kinds: new Set(['Compiling']), homes: new Set(['h']), envs: new Map()}]]), home: 'h'};
    const said = [], started = Date.now();
    assert.equal(await runWatched(command, {claim, env: {}, grace: 500, log: text => said.push(text)}), 3);
    assert.ok(Date.now() - started < 20000, `ended in ${Date.now() - started} ms, not when the stray did`);
    assert.ok(fs.existsSync(pid), 'the stray started');
    assert.match(said.join(''), /refused a cold build: serde[\s\S]*still holds its output open/);
  } finally { endStray(pid); fs.rmSync(root, {recursive: true, force: true, maxRetries: 5}); }
});
