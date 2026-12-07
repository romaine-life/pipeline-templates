import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {testToolEnvironment, toolDir} from '../rust/tools.mjs';
import {testToolDefs} from '../conventions.mjs';

// What the step runs, with run() recorded instead of run.
function recorded(names, platform) {
  const calls = [];
  const env = testToolEnvironment(names, platform, (command, args, options) => calls.push({command, args, env: options?.env}));
  return {env, calls};
}

// With CI_CACHE_ROOT set to root for the call.
function withCacheRoot(root, work) {
  const saved = process.env.CI_CACHE_ROOT;
  process.env.CI_CACHE_ROOT = root;
  try { return work(); } finally { if (saved === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved; }
}

test('no test-tool topic sets nothing up', () => {
  assert.deepEqual(recorded([], 'linux'), {env: {}, calls: []});
  assert.deepEqual(recorded(undefined, 'linux'), {env: {}, calls: []});
});

test('test tools are set up on Linux only', () => {
  assert.deepEqual(recorded(['bash', 'hexdump'], 'win32'), {env: {}, calls: []});
});

test('each tool is a pinned prebuilt package kept in the tool cache, set up once and pointed at; apt never runs', () => {
  withCacheRoot('/opt/hostedtoolcache/ci-suites', () => {
    const calls = [];
    const env = testToolEnvironment(['hexdump', 'bash', 'hexdump'], 'linux', (command, args, options) => calls.push({command, args, env: options?.env}), {PATH: '/usr/bin:/bin'});
    assert.equal(calls.length, 2, 'each tool once, however many members asked for it');
    assert.ok(calls.every(call => call.command === 'bash'), 'no apt-get, no sudo');
    for (const [call, name] of [[calls[0], 'hexdump'], [calls[1], 'bash']]) {
      const tool = testToolDefs[name];
      assert.equal(call.env.URL, `https://artifacts.home.romaine.life/${tool.deb}`);
      assert.equal(call.env.SHA256, tool.sha256);
      assert.equal(call.env.DIR, toolDir(name, tool));
      assert.ok(call.env.DIR.endsWith(`/opt/hostedtoolcache/ci-suites/test-tools/${name}-${tool.version}-${tool.sha256.slice(0, 12)}`), call.env.DIR);
      assert.match(call.args.at(-1), /\.ok/, 'unpacked only when not kept');
    }
    assert.equal(env.BASH_PATH, `${toolDir('bash', testToolDefs.bash)}/usr/bin/bash`);
    assert.equal(env.PATH, `${toolDir('hexdump', testToolDefs.hexdump)}/usr/bin:/usr/bin:/bin`);
    assert.doesNotMatch(calls.map(call => call.args.join(' ')).join('\n'), /apt-get|\bmake\b|configure/);
  });
});

// The unpack script itself, where bash runs it: a later job finds the package kept and downloads
// nothing (its URL here goes nowhere).
test('a kept package is not downloaded again', {skip: process.platform !== 'linux' && 'runs the unpack script with Linux bash'}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-'));
  try {
    withCacheRoot(root, () => {
      const dir = toolDir('hexdump', testToolDefs.hexdump, root);
      fs.mkdirSync(path.join(dir, 'usr/bin'), {recursive: true});
      fs.writeFileSync(path.join(dir, '.ok'), '');
      fs.writeFileSync(path.join(dir, 'usr/bin/hexdump'), '#!/bin/sh\necho kept-hexdump\n', {mode: 0o755});
      const seen = [];
      const env = testToolEnvironment(['hexdump'], 'linux', (command, args, options) =>
        seen.push(spawnSync(command, args, {env: {...process.env, ...options.env, URL: 'http://127.0.0.1:9/never'}, encoding: 'utf8'})));
      assert.equal(seen[0].status, 0, seen[0].stderr);
      assert.match(seen[0].stdout, /kept in .*\nkept-hexdump/);
      assert.ok(env.PATH.startsWith(path.join(dir, 'usr/bin')));
    });
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('a tool the conventions lack is refused by name', () => {
  assert.throws(() => recorded(['nope'], 'linux'), /test-tool-nope/);
});
