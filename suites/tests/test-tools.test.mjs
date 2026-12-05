import test from 'node:test';
import assert from 'node:assert/strict';
import {testToolEnvironment} from '../rust/tools.mjs';
import {testToolDefs} from '../conventions.mjs';

// What the step runs, with run() recorded instead of run.
function recorded(names, platform) {
  const calls = [];
  const env = testToolEnvironment(names, platform, (command, args, options) => calls.push({command, args, env: options?.env}));
  return {env, calls};
}

test('no test-tool topic sets nothing up', () => {
  assert.deepEqual(recorded([], 'linux'), {env: {}, calls: []});
  assert.deepEqual(recorded(undefined, 'linux'), {env: {}, calls: []});
});

test('test tools are set up on Linux only', () => {
  assert.deepEqual(recorded(['bash', 'hexdump'], 'win32'), {env: {}, calls: []});
});

test('apt tools are installed in one go, and a source tool is built and pointed at', () => {
  const saved = process.env.RUNNER_TOOL_CACHE;
  process.env.RUNNER_TOOL_CACHE = '/opt/hostedtoolcache';
  try {
    const {env, calls} = recorded(['hexdump', 'bash'], 'linux');
    const apt = calls.filter(call => call.args.includes('install'));
    assert.equal(apt.length, 1);
    assert.ok(apt[0].args.includes('bsdextrautils'));
    const built = calls.find(call => call.command === 'bash');
    const bash = testToolDefs.bash;
    assert.equal(built.env.URL, `https://artifacts.home.romaine.life/general/${bash.source}`);
    assert.equal(built.env.SHA256, bash.sha256);
    assert.equal(env.BASH_PATH, `${built.env.DIR}/bin/bash`);
    assert.match(built.env.DIR, /^\/opt\/hostedtoolcache\/test-tools\/bash-5\.3-0d5cd86965f8$/);
  } finally {
    if (saved === undefined) delete process.env.RUNNER_TOOL_CACHE; else process.env.RUNNER_TOOL_CACHE = saved;
  }
});

test('a tool the conventions lack is refused by name', () => {
  assert.throws(() => recorded(['nope'], 'linux'), /test-tool-nope/);
});
