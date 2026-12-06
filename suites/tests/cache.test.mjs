import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {cargoHomeFor, claimCopy, targetDirectory} from '../rust/cache.mjs';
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
// A prebuild's own Cargo home (release/group.mjs) is kept for its build folder copy, at a short path,
// reading the registry as the runner's home does (ORD-42).
test("Cargo's home kept for a build folder copy takes the runner's config, and keeps what it holds", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-home-')), saved = process.env.CI_CACHE_ROOT;
  process.env.CI_CACHE_ROOT = path.join(root, 'cache');
  try {
    const runner = path.join(root, 'runner');
    fs.mkdirSync(runner);
    fs.writeFileSync(path.join(runner, 'config.toml'), '[source.crates-io]\nreplace-with = "home"\n');
    const home = cargoHomeFor('ordos-ordos', 'build-windows-win32', {CARGO_HOME: runner});
    assert.match(path.relative(process.env.CI_CACHE_ROOT, home), /^cargo-home[\\/][0-9a-f]{12}$/);
    assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), '[source.crates-io]\nreplace-with = "home"\n');
    fs.mkdirSync(path.join(home, 'registry'));
    fs.writeFileSync(path.join(runner, 'config.toml'), '# changed\n');
    assert.equal(cargoHomeFor('ordos-ordos', 'build-windows-win32', {CARGO_HOME: runner}), home);
    assert.equal(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'), '# changed\n');
    assert.ok(fs.existsSync(path.join(home, 'registry')), 'what the home holds stays for the next run');
    assert.notEqual(cargoHomeFor('ordos-ordos', 'build-windows-win32.2', {CARGO_HOME: runner}), home, 'another copy has its own');
    assert.notEqual(cargoHomeFor('ordos-shows', 'build-windows-win32', {CARGO_HOME: runner}), home, 'another repository has its own');
  } finally {
    if (saved === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved;
    fs.rmSync(root, {recursive: true, force: true});
  }
});
// Two runs of one job that overlap build in different copies; the copy is free again once its run
// ends (PIPT-91). Each run is a real process through cargoCache, flock on Linux, a claim elsewhere.
// A prebuild's Cargo home goes with its copy, so it is never shared by two runs either (ORD-42).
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
    assert.notEqual(first.home, second.home);
    assert.equal(path.dirname(first.home), path.join(root, 'cache', 'cargo-home'));
    await end(first.child);
    const third = await start();
    assert.equal(third.folder, first.folder);
    assert.equal(third.home, first.home, "the copy's next run finds its Cargo home as it was left");
    await end(second.child); await end(third.child);
  } finally {
    for (const child of runs) if (child.exitCode === null) child.kill();
    fs.rmSync(root, {recursive: true, force: true});
  }
});
