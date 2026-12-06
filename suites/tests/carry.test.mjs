import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {builtAssets, carriedName, carry} from '../release/carry.mjs';

// A manifest-only release republishes the last release's files under its own tag (PIPT-109).
test('a carried file takes the new tag where its name holds the old one or its version', () => {
  assert.equal(carriedName('forgejo-v0.1.4-windows-amd64.exe', 'v0.1.4', 'v0.1.5'), 'forgejo-v0.1.5-windows-amd64.exe');
  assert.equal(carriedName('tool_0.1.4_linux_amd64.tar.gz', 'v0.1.4', 'v0.1.5'), 'tool_0.1.5_linux_amd64.tar.gz');
  assert.equal(carriedName('tool.exe', 'v0.1.4', 'v0.1.5'), 'tool.exe');
});
test("a release's built files are its local part's, without the sums and signatures finalize and signing write", () => {
  const assets = [{name: 'tool.zip'}, {name: 'tool.zip.signature.json'}, {name: 'SHA256SUMS'}, {name: 'tool.exe'}];
  assert.deepEqual(builtAssets({assets}).map(asset => asset.name), ['tool.zip', 'tool.exe']);
  const body = `Joined release from x.\n\n<!-- ci-release-v2\n${JSON.stringify({plan: {version: 1}, receipts: {local: {files: [{name: 'tool.zip'}, {name: 'tool.zip.signature.json'}]}}})}\n-->`;
  assert.deepEqual(builtAssets({assets, body}).map(asset => asset.name), ['tool.zip']);
});
test("carrying downloads the last release's files under the new names and signs the archives for the new tag", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-')), saved = {...process.env};
  try {
    Object.assign(process.env, {GITHUB_SERVER_URL: 'https://forgejo.test', GITHUB_REPOSITORY: 'o/r'});
    const files = {'tool-v0.1.4.zip': 'zip bytes', 'tool.exe': 'exe bytes'};
    const release = {draft: false, prerelease: false, assets: [...Object.entries(files).map(([name, text]) => ({name, size: text.length, browser_download_url: `https://forgejo.test/o/r/releases/download/v0.1.4/${name}`})), {name: 'SHA256SUMS', size: 1, browser_download_url: 'https://forgejo.test/x'}]};
    const asked = [], signed = [];
    const result = await carry({from: 'v0.1.4', to: 'v0.1.5', directory: dir, token: 'read',
      get: async url => { asked.push(url); return release; },
      fetch: async (url, options) => { assert.equal(options.headers.Authorization, 'token read'); return new Response(files[url.split('/').at(-1)]); },
      sign: async (directory, options) => signed.push([directory, options]), log: () => {}});
    assert.match(asked[0], /\/releases\/tags\/v0\.1\.4$/);
    assert.deepEqual(result, ['tool-v0.1.5.zip', 'tool.exe']);
    assert.equal(fs.readFileSync(path.join(dir, 'tool-v0.1.5.zip'), 'utf8'), 'zip bytes');
    assert.deepEqual(signed, [[dir, {archivesOnly: true}]]);
    // A short read, or a release still a draft, carries nothing.
    await assert.rejects(carry({from: 'v0.1.4', to: 'v0.1.5', directory: dir, token: 'read', get: async () => release, fetch: async () => new Response('short'), sign: async () => {}, log: () => {}}), /read 5 bytes/);
    await assert.rejects(carry({from: 'v0.1.4', to: 'v0.1.5', directory: dir, token: 'read', get: async () => ({...release, draft: true}), sign: async () => {}, log: () => {}}), /not a published release/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved); fs.rmSync(dir, {recursive: true, force: true});
  }
});
