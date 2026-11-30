import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {checkManifest} from '../release/manifest.mjs';
import {relevant} from '../input-patterns.mjs';
import {plan} from '../check.mjs';
import {tool, tools} from '../tools.mjs';

const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true})); return dir; };

// at-update's own check reads the manifest as the repository's, and its error is the check's.
test('the manifest check is at-update manifest check on the repository\'s at-app.json, failing with its error', async t => {
  const file = path.join(temp(t), 'at-app.json');
  const calls = [];
  const run = answer => async args => { calls.push(args); return answer; };
  assert.deepEqual(await checkManifest({file, repository: 'o/app', run: run({status: 0})}), {ok: true, message: `${file}: none; at-update installs nothing from o/app`});
  assert.deepEqual(calls, []);
  fs.writeFileSync(file, '{"schema": 1}');
  assert.deepEqual(await checkManifest({file, repository: 'o/app', run: run({status: 0, stdout: 'o/app: at-app.json reads as at-update v0.1.63 installs it: app\n', stderr: ''})}),
    {ok: true, message: 'o/app: at-app.json reads as at-update v0.1.63 installs it: app'});
  const refused = "at-update manifest check: at-app.json: invalid character 'o' in string escape code";
  assert.deepEqual(await checkManifest({file, repository: 'o/app', run: run({status: 1, stdout: '', stderr: `${refused}\n`})}), {ok: false, message: refused});
  assert.deepEqual(calls, [['manifest', 'check', file, 'o/app'], ['manifest', 'check', file, 'o/app']]);
});

test('the manifest check runs when the root\'s at-app.json changed, on a PC as in CI', () => {
  assert.ok(relevant(['at-app.json'], 'release.manifest', []));
  for (const files of [['src/at-app.json'], ['main.go', 'README.md']]) assert.equal(relevant(files, 'release.manifest', []), false, files.join());
  for (const platform of ['linux', 'win32']) {
    const [job, ...rest] = plan('release', {manifest: 'true'}, {}, platform);
    assert.equal(rest.length, 0);
    assert.equal(job.name, 'release/check-manifest');
    assert.deepEqual(job.steps.map(s => [path.basename(s.args[0]), s.args.slice(1)]), [['manifest.mjs', []]]);
  }
  assert.deepEqual(plan('release', {manifest: 'false'}, {}), []);
});

// at-update is one program per platform from its release on Forgejo, read with a token.
test('at-update is its pinned release\'s program, downloaded with the Forgejo token and checked', async t => {
  for (const platform of ['linux', 'win32']) {
    const [version, url, sha, binary, options] = tools.atUpdate[platform];
    assert.equal(url, `https://forgejo.romaine.life/romaine-life/at-update/releases/download/${version}/at-update-${platform === 'linux' ? 'linux-amd64' : 'windows-amd64.exe'}`);
    assert.match(sha, /^[0-9a-f]{64}$/);
    assert.equal(binary, platform === 'linux' ? 'at-update' : 'at-update.exe');
    assert.deepEqual(options, {executable: true});
  }
  const bytes = Buffer.from('#!/bin/sh\necho checked\n'), sha = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
  const saved = {fetch: globalThis.fetch, root: process.env.CI_CACHE_ROOT, token: process.env.FORGEJO_TOKEN, spec: tools.probe};
  t.after(() => {
    globalThis.fetch = saved.fetch; tools.probe = saved.spec;
    for (const [key, value] of [['CI_CACHE_ROOT', saved.root], ['FORGEJO_TOKEN', saved.token]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  process.env.CI_CACHE_ROOT = temp(t);
  process.env.FORGEJO_TOKEN = 'job-token';
  const asked = [];
  globalThis.fetch = async (url, options) => { asked.push([url, options.headers, options.redirect]); return new Response(bytes); };
  const entry = (version, name, pin) => [version, `https://forgejo.romaine.life/o/probe/releases/download/${version}/${name}`, pin, name, {executable: true}];
  tools.probe = {linux: entry('v1', 'probe', sha), win32: entry('v1', 'probe.exe', sha)};
  const program = await tool('probe');
  assert.deepEqual(fs.readFileSync(program), bytes);
  if (process.platform !== 'win32') assert.ok(fs.statSync(program).mode & 0o100, 'executable');
  // Kept: a second ask downloads nothing.
  assert.equal(await tool('probe'), program);
  assert.deepEqual(asked, [[tools.probe[process.platform][1], {Authorization: 'token job-token'}, 'error']]);
  tools.probe = {linux: entry('v2', 'probe', '0'.repeat(64)), win32: entry('v2', 'probe.exe', '0'.repeat(64))};
  await assert.rejects(tool('probe'), new RegExp(`probe checksum mismatch: the list has 0{64}, the download is ${sha}`));
});
