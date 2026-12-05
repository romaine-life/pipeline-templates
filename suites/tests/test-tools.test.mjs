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

test('apt tools are installed in one go, and a prebuilt package is unpacked for the job and pointed at', () => {
  const saved = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = '/runner/_temp';
  try {
    const {env, calls} = recorded(['hexdump', 'bash'], 'linux');
    const apt = calls.filter(call => call.args.includes('install'));
    assert.equal(apt.length, 1);
    assert.ok(apt[0].args.includes('bsdextrautils'));
    const unpacked = calls.find(call => call.command === 'bash');
    const bash = testToolDefs.bash;
    assert.equal(unpacked.env.URL, `https://artifacts.home.romaine.life/${bash.deb}`);
    assert.equal(unpacked.env.SHA256, bash.sha256);
    assert.equal(unpacked.env.DIR, '/runner/_temp/test-tools/bash-5.3.9');
    assert.equal(env.BASH_PATH, '/runner/_temp/test-tools/bash-5.3.9/usr/bin/bash');
    // Nothing is built, and nothing outlives the job: no make, no tool cache.
    assert.doesNotMatch(calls.map(call => `${call.command} ${call.args.join(' ')}`).join('\n'), /\bmake\b|configure|RUNNER_TOOL_CACHE/);
  } finally {
    if (saved === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = saved;
  }
});

test('a tool the conventions lack is refused by name', () => {
  assert.throws(() => recorded(['nope'], 'linux'), /test-tool-nope/);
});
