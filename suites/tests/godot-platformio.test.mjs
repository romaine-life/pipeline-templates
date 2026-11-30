import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {godotMinor, godotProjects, platformioProjects} from '../conventions.mjs';
import {failure} from '../godot/check.mjs';
import {found, checkVariants, nativeJob} from '../fingerprints.mjs';
import {relevant} from '../input-patterns.mjs';
import {godot, tool, tools} from '../tools.mjs';
import {plan} from '../check.mjs';

test('a Godot project runs the minor its project.godot names, and each pinned minor names its patch and Godot\'s SHA-512', () => {
  assert.equal(godotMinor('config_version=5\n\n[application]\nconfig/features=PackedStringArray("4.7", "Forward Plus")\n'), '4.7');
  assert.equal(godotMinor('config/features=PackedStringArray("Mobile", "4.5")\n'), '4.5');
  assert.throws(() => godotMinor('[application]\nconfig/name="x"\n', 'game/project.godot'), /game\/project.godot: config\/features names no Godot version/);
  for (const [minor, pin] of Object.entries(godot)) {
    for (const platform of ['linux', 'win32']) {
      const [version, url, sha, binary] = pin[platform];
      assert.ok(version.startsWith(`${minor}.`), `${minor} ${platform}`);
      assert.match(url, new RegExp(`^https://artifacts\\.home\\.romaine\\.life/general/github/godotengine/godot-builds/releases/download/${version.replaceAll('.', '\\.')}-stable/`));
      assert.match(sha, /^[0-9a-f]{128}$/);
      assert.ok(binary.includes(`Godot_v${version}-stable_`), binary);
    }
  }
});

test('the projects are each folder holding a project.godot or a platformio.ini', () => {
  assert.deepEqual(godotProjects(['project.godot', 'game/main.gd', 'tools/editor/project.godot']), ['.', 'tools/editor']);
  assert.deepEqual(platformioProjects(['firmware/platformio.ini', 'firmware/src/main.cpp', 'README.md']), ['firmware']);
  assert.deepEqual(platformioProjects(['src/main.cpp']), []);
});

test('Godot\'s error lines fail the check; its other output doesn\'t', () => {
  assert.equal(failure('Godot Engine v4.5.1.stable\nok    res://game/main.gd\n'), undefined);
  assert.equal(failure('x\nSCRIPT ERROR: Parse Error: Identifier "Tune" not declared.\n   at: res://a.gd:3\n'), 'SCRIPT ERROR: Parse Error: Identifier "Tune" not declared.');
  assert.equal(failure('  ERROR: Failed to load script "res://a.gd" with error "Parse error".\r\n'), 'ERROR: Failed to load script "res://a.gd" with error "Parse error".');
  assert.equal(failure('verify: all passed, no ERRORS here\n'), undefined);
});

test('the Godot check reads the whole project; the PlatformIO build reads each project folder whole', async t => {
  assert.ok(relevant(['scenes/main.tscn'], 'godot.project'));
  assert.equal(relevant(['docs/design.md'], 'godot.project'), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platformio-'));
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); fs.rmSync(dir, {recursive: true, force: true}); });
  process.chdir(dir);
  const {spawnSync} = await import('node:child_process');
  fs.mkdirSync('firmware/src', {recursive: true});
  fs.writeFileSync('firmware/platformio.ini', '[env:teensy41]\n');
  fs.writeFileSync('firmware/src/main.cpp', 'int main() {}\n');
  fs.writeFileSync('notes.txt', 'x\n');
  for (const args of [['init', '-q'], ['add', '.']]) assert.equal(spawnSync('git', args).status, 0);
  const patterns = await found('platformio.build', {});
  assert.deepEqual(patterns, ['firmware/**']);
  assert.ok(relevant(['firmware/src/main.cpp'], 'platformio.build', patterns));
  assert.ok(relevant(['other/platformio.ini'], 'platformio.build', patterns));
  assert.equal(relevant(['notes.txt', 'tools/read.py'], 'platformio.build', patterns), false);
});

test('each suite has one Linux check, which pull-request check runs through the suite\'s script', () => {
  for (const [suite, check, job, script] of [['godot', 'godot.project', 'check-project', 'godot/check.mjs'], ['platformio', 'platformio.build', 'check-build', 'platformio/build.mjs']]) {
    assert.deepEqual(checkVariants(suite, {}).map(entry => entry.key), [`${check}/ubuntu-latest`]);
    assert.equal(nativeJob(check, 'ubuntu-latest'), job);
    const output = check.split('.')[1];
    const [planned] = plan(suite, {[output]: 'true'}, {}, 'linux');
    assert.equal(planned.name, `${suite}/${job}`);
    assert.deepEqual(planned.steps.map(step => path.relative(path.dirname(path.dirname(step.args[0])), step.args[0]).replaceAll('\\', '/')), [script]);
    assert.deepEqual(plan(suite, {[output]: 'false'}, {}, 'linux'), []);
  }
});

test('a tool pinned by a SHA-512 is checked against it', async t => {
  const bytes = Buffer.from('#!/bin/sh\necho godot\n'), sha512 = crypto.createHash('sha512').update(bytes).digest('hex');
  const saved = {fetch: globalThis.fetch, root: process.env.CI_CACHE_ROOT};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-sha512-'));
  t.after(() => {
    globalThis.fetch = saved.fetch;
    if (saved.root === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved.root;
    fs.rmSync(root, {recursive: true, force: true});
  });
  process.env.CI_CACHE_ROOT = root;
  globalThis.fetch = async () => new Response(bytes);
  const entry = (version, pin) => ({linux: [version, `https://artifacts.home.romaine.life/general/p/${version}`, pin, 'probe', {executable: true}], win32: [version, `https://artifacts.home.romaine.life/general/p/${version}`, pin, 'probe.exe', {executable: true}]});
  assert.equal(tools.probe512, undefined);
  assert.deepEqual(fs.readFileSync(await tool('probe512', entry('v1', sha512))), bytes);
  await assert.rejects(tool('probe512', entry('v2', '0'.repeat(128))), new RegExp(`probe512 checksum mismatch: the list has 0{128}, the download is ${sha512}`));
});
