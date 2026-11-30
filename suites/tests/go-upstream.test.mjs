// A Go fork's source: upstream's module at VERSION, with the repository's patches (go/upstream.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {zipSync, strToU8} from 'fflate';
import {moduleFiles, patchFiles, prepareUpstream, readUpstream, zipURL} from '../go/upstream.mjs';
import {goReleaserBuilds, unreleasedCommands} from '../go/goreleaser.mjs';

const settings = JSON.stringify({module: 'code.forgejo.org/forgejo/runner', patches: ['windows/patches', 'patches']});
const source = {module: 'code.forgejo.org/forgejo/runner/v13', version: 'v13.2.1'};
const moduleZip = (files, prefix = 'code.forgejo.org/forgejo/runner/v13@v13.2.1/') =>
  Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [prefix + name, strToU8(text)]))));
const patch = (file, before, after) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;

test('the module is named for its major version, read from VERSION, and fetched from the home Go proxy', () => {
  assert.deepEqual(readUpstream(settings, 'v13.2.1\n'), {...source, patches: ['windows/patches', 'patches']});
  assert.equal(readUpstream(JSON.stringify({module: 'example.com/lib'}), 'v1.4.0').module, 'example.com/lib', 'v0 and v1 take no suffix');
  assert.equal(zipURL({module: 'github.com/BurntSushi/toml', version: 'v1.4.0'}), 'https://artifacts.home.romaine.life/go/go/github.com/!burnt!sushi/toml/@v/v1.4.0.zip');
  assert.throws(() => readUpstream(JSON.stringify({module: 'code.forgejo.org/forgejo/runner/v13'}), 'v13.2.1'), /without the \/vN/);
  assert.throws(() => readUpstream(settings, 'v13.2'), /VERSION names the upstream release/);
  assert.throws(() => readUpstream(JSON.stringify({module: 'example.com/lib', ref: 'main'}), 'v1.0.0'), /unknown field ref/);
  assert.throws(() => readUpstream(JSON.stringify({module: 'example.com/lib', patches: ['../elsewhere']}), 'v1.0.0'), /repository-relative/);
});

test("the module zip's files come out of its one module@version folder, and nothing outside it", () => {
  assert.deepEqual(Object.keys(moduleFiles(moduleZip({'go.mod': 'module x\n', 'main.go': 'package main\n'}), source)).sort(), ['go.mod', 'main.go']);
  assert.throws(() => moduleFiles(moduleZip({'go.mod': ''}, 'code.forgejo.org/forgejo/runner/v12@v13.2.1/'), source), /outside the module/);
  assert.throws(() => moduleFiles(moduleZip({'main.go': ''}), source), /no go\.mod/);
});

test('the patches apply folder by folder, in the order release/upstream.json lists them, each folder by name', () => {
  const listing = {'windows/patches': ['0002-b.patch', '0001-a.patch', 'README.md'], patches: ['0001-c.patch']};
  assert.deepEqual(patchFiles(['windows/patches', 'patches'], folder => listing[folder]), ['windows/patches/0001-a.patch', 'windows/patches/0002-b.patch', 'patches/0001-c.patch']);
  assert.throws(() => patchFiles(['empty'], () => []), /empty holds no \.patch/);
});

test("a build's dir is the folder it builds in, the root by default, and a cmd/ program is matched through it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-dirs-')), cwd = process.cwd();
  try {
    process.chdir(dir);
    fs.writeFileSync('.goreleaser.yaml', 'version: 2\nbuilds:\n  - {id: runner, dir: upstream/, main: ., targets: [windows_amd64_v1]}\n  - {id: drain, dir: windows/drain, main: ., targets: [windows_amd64_v1]}\n  - {id: tool, main: ./cmd/tool, targets: [linux_amd64_v1]}\n');
    const builds = goReleaserBuilds();
    assert.deepEqual(builds.map(b => b.dir), ['upstream', 'windows/drain', '.']);
    fs.mkdirSync('cmd/tool', {recursive: true}); fs.writeFileSync('cmd/tool/main.go', 'package main\n');
    fs.mkdirSync('cmd/other', {recursive: true}); fs.writeFileSync('cmd/other/main.go', 'package main\n');
    assert.deepEqual(unreleasedCommands(builds), ['cmd/other']);
    fs.writeFileSync('.goreleaser.yaml', 'version: 2\nbuilds:\n  - {id: x, dir: ../out, main: ., targets: [linux_amd64_v1]}\n');
    assert.throws(() => goReleaserBuilds(), /repository-relative/);
  } finally {
    process.chdir(cwd);
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('upstream/ is the module with every patch applied, and a patch that no longer applies is named', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-upstream-')), cwd = process.cwd();
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); };
  try {
    spawnSync('git', ['init', '-q', dir]);
    write('VERSION', 'v13.2.1\n');
    write('release/upstream.json', settings);
    write('windows/patches/0001-windows.patch', patch('main.go', 'one', 'two'));
    write('patches/0001-both.patch', patch('main.go', 'two', 'three'));
    process.chdir(dir);
    const urls = [];
    const get = async url => { urls.push(url); return moduleZip({'go.mod': 'module code.forgejo.org/forgejo/runner/v13\n', 'main.go': 'one\n', 'act/x.go': 'package act\n'}); };
    assert.equal(await prepareUpstream({get, files: () => [], log: () => {}}), 'upstream/go.mod');
    assert.deepEqual(urls, ['https://artifacts.home.romaine.life/go/go/code.forgejo.org/forgejo/runner/v13/@v/v13.2.1.zip']);
    assert.equal(fs.readFileSync('upstream/main.go', 'utf8'), 'three\n', 'windows/patches first, then patches');
    assert.equal(fs.readFileSync('upstream/act/x.go', 'utf8'), 'package act\n');
    // Run again, it starts from the module afresh.
    assert.equal(await prepareUpstream({get, files: () => [], log: () => {}}), 'upstream/go.mod');
    assert.equal(fs.readFileSync('upstream/main.go', 'utf8'), 'three\n');
    write('patches/0001-both.patch', patch('main.go', 'four', 'five'));
    await assert.rejects(prepareUpstream({get, files: () => [], log: () => {}}), /patches\/0001-both\.patch no longer applies to code\.forgejo\.org\/forgejo\/runner\/v13@v13\.2\.1/);
    await assert.rejects(prepareUpstream({get, files: () => ['upstream/go.mod'], log: () => {}}), /can't track files there/);
    fs.rmSync('release/upstream.json');
    assert.equal(await prepareUpstream({get: () => assert.fail('nothing to fetch'), files: () => []}), 'go.mod', 'without release/upstream.json, the root go.mod');
  } finally {
    process.chdir(cwd);
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
