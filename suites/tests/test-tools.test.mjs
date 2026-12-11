import test from 'node:test';
import assert from 'node:assert/strict';
import {platformTools, testToolEnvironment} from '../rust/tools.mjs';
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

test('each test tool is set up on its own platform only', () => {
  assert.deepEqual(recorded(['bash', 'hexdump'], 'win32'), {env: {}, calls: []});
  assert.deepEqual(recorded(['conpty'], 'linux'), {env: {}, calls: []});
  assert.deepEqual(platformTools(['bash', 'conpty', 'hexdump'], 'linux'), ['bash', 'hexdump']);
  assert.deepEqual(platformTools(['bash', 'conpty', 'hexdump'], 'win32'), ['conpty']);
  assert.deepEqual(platformTools(['bash', 'conpty'], 'darwin'), []);
});

test('a NuGet package is unpacked on Windows, checked by its sha256, its files in one folder the tests are pointed at', () => {
  const saved = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = 'C:\\runner\\_temp';
  try {
    const {env, calls} = recorded(['conpty'], 'win32');
    assert.equal(calls.length, 1);
    const [call] = calls;
    const conpty = testToolDefs.conpty;
    assert.equal(call.command, 'pwsh');
    assert.equal(call.env.URL, `https://artifacts.home.romaine.life/${conpty.nupkg}`);
    assert.equal(call.env.SHA256, conpty.sha256);
    assert.equal(call.env.DIR, 'C:\\runner\\_temp\\test-tools\\conpty-1.25.261109001');
    assert.equal(call.env.FILES, 'conpty.dll=runtimes/win-x64/native/conpty.dll;OpenConsole.exe=build/native/runtimes/x64/OpenConsole.exe');
    assert.match(call.args.at(-1), /Get-FileHash -Algorithm SHA256/);
    assert.deepEqual(env, {IX_TEST_CONPTY: 'C:\\runner\\_temp\\test-tools\\conpty-1.25.261109001'});
  } finally {
    if (saved === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = saved;
  }
});

test('conpty is the package ix/ix\'s release pins', () => {
  assert.match(testToolDefs.conpty.nupkg, new RegExp(`/${testToolDefs.conpty.version}/microsoft\\.windows\\.console\\.conpty\\.${testToolDefs.conpty.version.replaceAll('.', '\\.')}\\.nupkg$`));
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

test('a released program is downloaded for the job, checked by its sha256, made runnable and pointed at', () => {
  const saved = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = '/runner/_temp';
  try {
    const {env, calls} = recorded(['forgejo-runner'], 'linux');
    assert.equal(calls.length, 1);
    const [call] = calls;
    const runner = testToolDefs['forgejo-runner'];
    assert.equal(call.command, 'bash');
    assert.equal(call.env.URL, `https://artifacts.home.romaine.life/${runner.bin}`);
    assert.equal(call.env.SHA256, runner.sha256);
    assert.equal(call.env.DIR, '/runner/_temp/test-tools/forgejo-runner-13.2.1');
    assert.match(call.args.at(-1), /sha256sum -c -\nchmod 0755/);
    assert.deepEqual(env, {SOURCE_FORGEJO_RUNNER: '/runner/_temp/test-tools/forgejo-runner-13.2.1/forgejo-runner'});
    assert.deepEqual(recorded(['forgejo-runner'], 'win32'), {env: {}, calls: []});
  } finally {
    if (saved === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = saved;
  }
});

test('forgejo-runner is upstream\'s release of the version it names', () => {
  const runner = testToolDefs['forgejo-runner'];
  const version = runner.version.replaceAll('.', '\\.');
  assert.match(runner.bin, new RegExp(`/v${version}/forgejo-runner-${version}-linux-amd64$`));
});

test('a tool the conventions lack is refused by name', () => {
  assert.throws(() => recorded(['nope'], 'linux'), /test-tool-nope/);
});
