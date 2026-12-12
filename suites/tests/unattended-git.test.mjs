import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {globalConfigs, unattendedGit} from '../unattended-git.mjs';

const git = (args, env) => spawnSync('git', args, {env, encoding: 'utf8', timeout: 30_000});

test('the job\'s git keeps the PC\'s global settings but no credential helper', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'unattended-home-'));
  try {
    fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = PC user\n[credential]\n\thelper = manager\n');
    const set = unattendedGit(path.join(home, 'job'), {}, home);
    const env = {...process.env, ...set, GIT_CONFIG_NOSYSTEM: '1'};
    // The runner's own config comes out too: the Windows runners give every job
    // GIT_CONFIG_PARAMETERS='credential.helper=' (forgejo-runner#35, kb
    // windows-runner-jobs-no-user-credential), which would add an empty helper of its own.
    delete env.GIT_CONFIG_COUNT;
    delete env.GIT_CONFIG_PARAMETERS;
    delete env.GIT_CONFIG_PARAMETERS;
    assert.equal(git(['config', 'user.name'], env).stdout.trim(), 'PC user');
    assert.deepEqual(git(['config', '--get-all', 'credential.helper'], env).stdout.split('\n'), ['manager', '', '']);
    assert.deepEqual([set.GIT_TERMINAL_PROMPT, set.GCM_INTERACTIVE, set.GIT_HTTP_LOW_SPEED_LIMIT, set.GIT_HTTP_LOW_SPEED_TIME], ['0', 'never', '10', '60']);
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
});

test('the global configs are git\'s own, or the one GIT_CONFIG_GLOBAL names', () => {
  assert.deepEqual(globalConfigs({}, '/h'), [path.join('/h', '.config', 'git', 'config'), path.join('/h', '.gitconfig')]);
  assert.deepEqual(globalConfigs({XDG_CONFIG_HOME: '/x'}, '/h'), [path.join('/x', 'git', 'config'), path.join('/h', '.gitconfig')]);
  assert.deepEqual(globalConfigs({GIT_CONFIG_GLOBAL: '/g'}, '/h'), ['/g']);
});

// tuimail run 573: Forgejo refused the fetch, git asked the PC's credential helper, and the helper
// never answered. Here the PC's helper never answers either; the job's git must fail regardless.
test('a refused fetch fails at once though the PC\'s credential helper would never answer', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'unattended-home-'));
  const server = http.createServer((request, response) => {
    response.writeHead(401, {'WWW-Authenticate': 'Basic realm="forgejo"'});
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const hang = path.join(home, 'hang.mjs').replace(/\\/g, '/');
    fs.writeFileSync(hang, 'setInterval(() => {}, 1000);\n');
    fs.writeFileSync(path.join(home, '.gitconfig'), `[credential]\n\thelper = "!node '${hang}'"\n`);
    const set = unattendedGit(path.join(home, 'job'), {}, home);
    const env = {...process.env, ...set, GIT_CONFIG_NOSYSTEM: '1'};
    delete env.GIT_CONFIG_COUNT;
    const started = Date.now();
    const child = spawn('git', ['ls-remote', `http://127.0.0.1:${server.address().port}/ordos/buildinfo`], {env, stdio: ['ignore', 'ignore', 'pipe']});
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve('waited 20s'); }, 20_000);
      child.on('exit', exit => { clearTimeout(timer); resolve(exit); });
    });
    assert.notEqual(code, 'waited 20s', 'git waited on the credential helper');
    assert.notEqual(code, 0);
    assert.match(stderr, /terminal prompts disabled|Authentication failed/);
    assert.ok(Date.now() - started < 20_000);
  } finally {
    server.close();
    fs.rmSync(home, {recursive: true, force: true});
  }
});
