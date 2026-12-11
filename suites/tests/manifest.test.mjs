import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {checker, checkManifest} from '../release/manifest.mjs';
import {relevant} from '../input-patterns.mjs';
import {plan} from '../check.mjs';
import {tool, tools} from '../tools.mjs';

const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true})); return dir; };

// at-update's own rules (manifest-check, on the at-app crate) read the manifest as the
// repository's, and their error is the check's.
test('the manifest check is manifest-check on the repository\'s at-app.json, failing with its error', async t => {
  const file = path.join(temp(t), 'at-app.json');
  const calls = [];
  const run = answer => async args => { calls.push(args); return answer; };
  assert.deepEqual(await checkManifest({file, repository: 'o/app', run: run({status: 0})}), {ok: true, message: `${file}: none; the package manager installs nothing from o/app`});
  assert.deepEqual(calls, []);
  fs.writeFileSync(file, '{"schema": 1}');
  assert.deepEqual(await checkManifest({file, repository: 'o/app', run: run({status: 0, stdout: 'o/app: at-app.json reads as at-update installs it: app\n', stderr: ''})}),
    {ok: true, message: 'o/app: at-app.json reads as at-update installs it: app'});
  const refused = "at-app.json: invalid character 'o' in string escape code";
  assert.deepEqual(await checkManifest({file, repository: 'o/app', run: run({status: 1, stdout: '', stderr: `${refused}\n`})}), {ok: false, message: refused});
  assert.deepEqual(calls, [[file, 'o/app'], [file, 'o/app']]);
});

// Without a file named, the check reads the first of the root's package.toml, at-app.toml and
// at-app.json (SES-633, AU-11), and a root holding two fails: the package manager reads the first
// alone.
test('the manifest check reads the root\'s package.toml, else at-app.toml, else at-app.json, and refuses two', async t => {
  const saved = process.cwd();
  t.after(() => process.chdir(saved));
  process.chdir(temp(t));
  const calls = [];
  const run = async args => { calls.push(args); return {status: 0, stdout: 'read\n', stderr: ''}; };
  assert.deepEqual(await checkManifest({repository: 'o/app', run}), {ok: true, message: 'package.toml or at-app.toml or at-app.json: none; the package manager installs nothing from o/app'});
  fs.writeFileSync('at-app.json', '{}');
  assert.deepEqual(await checkManifest({repository: 'o/app', run}), {ok: true, message: 'read'});
  fs.writeFileSync('at-app.toml', 'schema = 1');
  assert.deepEqual(await checkManifest({repository: 'o/app', run}), {ok: false, message: 'at-app.toml and at-app.json are both here: the package manager reads at-app.toml alone, so remove at-app.json'});
  fs.rmSync('at-app.json');
  assert.deepEqual(await checkManifest({repository: 'o/app', run}), {ok: true, message: 'read'});
  fs.writeFileSync('package.toml', 'schema = 1');
  assert.deepEqual(await checkManifest({repository: 'o/app', run}), {ok: false, message: 'package.toml and at-app.toml are both here: the package manager reads package.toml alone, so remove at-app.toml'});
  fs.rmSync('at-app.toml');
  assert.deepEqual(await checkManifest({repository: 'o/app', run}), {ok: true, message: 'read'});
  assert.deepEqual(calls, [['at-app.json', 'o/app'], ['at-app.toml', 'o/app'], ['package.toml', 'o/app']]);
});

test('the manifest check runs when the root\'s package.toml, at-app.toml or at-app.json changed, on a PC as in CI', () => {
  assert.ok(relevant(['package.toml'], 'release.manifest', []));
  assert.ok(relevant(['at-app.toml'], 'release.manifest', []));
  assert.ok(relevant(['at-app.json'], 'release.manifest', []));
  for (const files of [['src/at-app.json'], ['src/at-app.toml'], ['main.go', 'README.md']]) assert.equal(relevant(files, 'release.manifest', []), false, files.join());
  for (const platform of ['linux', 'win32']) {
    const [job, ...rest] = plan('release', {manifest: 'true'}, {}, platform);
    assert.equal(rest.length, 0);
    assert.equal(job.name, 'release/check-manifest');
    assert.deepEqual(job.steps.map(s => [path.basename(s.args[0]), s.args.slice(1)]), [['manifest.mjs', []]]);
  }
  assert.deepEqual(plan('release', {manifest: 'false'}, {}), []);
});

// manifest-check is built from its source beside manifest.mjs once, with four jobs and its
// lock, and kept: a second ask builds nothing.
test('manifest-check is built once from its locked source and kept', t => {
  const saved = process.env.CI_CACHE_ROOT;
  t.after(() => { if (saved === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved; });
  process.env.CI_CACHE_ROOT = temp(t);
  const program = process.platform === 'win32' ? 'manifest-check.exe' : 'manifest-check';
  const builds = [];
  const build = (command, args) => {
    builds.push([command, ...args.slice(0, 3)]);
    const target = args[args.indexOf('--target-dir') + 1];
    fs.mkdirSync(path.join(target, 'release'), {recursive: true});
    fs.writeFileSync(path.join(target, 'release', program), 'built');
  };
  const executable = checker({build});
  assert.equal(path.basename(executable), program);
  assert.equal(fs.readFileSync(executable, 'utf8'), 'built');
  assert.equal(checker({build}), executable);
  assert.deepEqual(builds, [['cargo', 'build', '--release', '--locked']]);
});

// A tool is its pinned download, checked against its SHA-256 and kept.
test('a tool is its pinned download, checked and kept', async t => {
  const bytes = Buffer.from('#!/bin/sh\necho checked\n'), sha = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
  const saved = {fetch: globalThis.fetch, root: process.env.CI_CACHE_ROOT, spec: tools.probe};
  t.after(() => {
    globalThis.fetch = saved.fetch; tools.probe = saved.spec;
    if (saved.root === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved.root;
  });
  process.env.CI_CACHE_ROOT = temp(t);
  const asked = [];
  globalThis.fetch = async (url, options) => { asked.push([url, options.redirect]); return new Response(bytes); };
  const entry = (version, name, pin) => [version, `https://artifacts.home.romaine.life/general/probe/${version}/${name}`, pin, name, {executable: true}];
  tools.probe = {linux: entry('v1', 'probe', sha), win32: entry('v1', 'probe.exe', sha)};
  const program = await tool('probe');
  assert.deepEqual(fs.readFileSync(program), bytes);
  if (process.platform !== 'win32') assert.ok(fs.statSync(program).mode & 0o100, 'executable');
  // Kept: a second ask downloads nothing.
  assert.equal(await tool('probe'), program);
  assert.deepEqual(asked, [[tools.probe[process.platform][1], 'error']]);
  tools.probe = {linux: entry('v2', 'probe', '0'.repeat(64)), win32: entry('v2', 'probe.exe', '0'.repeat(64))};
  await assert.rejects(tool('probe'), new RegExp(`probe checksum mismatch: the list has 0{64}, the download is ${sha}`));
});
