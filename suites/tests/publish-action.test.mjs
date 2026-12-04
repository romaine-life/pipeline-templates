import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {capture, run} from '../lib.mjs';
import {audiences} from '../forgejo-token.mjs';
import {artifact, artifactType, main, movesMain, orasImage, taggedCommit} from '../publish-action.mjs';

const A = 'a'.repeat(40), B = 'b'.repeat(40);

test('main moves forward only: a run finishing late never takes it back', () => {
  const history = [A, B]; // A, then B
  const isAncestor = (a, b) => history.indexOf(a) <= history.indexOf(b) && history.includes(a) && history.includes(b);
  assert.equal(movesMain(A, null, isAncestor), true);
  assert.equal(movesMain(A, A, isAncestor), true);
  assert.equal(movesMain(B, A, isAncestor), true);
  assert.equal(movesMain(A, B, isAncestor), false);
  // A commit main's history doesn't have (a force push left it) is older.
  assert.equal(movesMain(B, 'c'.repeat(40), isAncestor), true);
});

test('the main tag\'s commit is its revision annotation, null when nothing is tagged', () => {
  const answer = result => () => ({status: 0, stderr: '', ...result});
  assert.equal(taggedCommit('oras', 'main', [], answer({stdout: JSON.stringify({annotations: {'org.opencontainers.image.revision': A}})})), A);
  assert.equal(taggedCommit('oras', 'main', [], answer({status: 1, stderr: 'Error: forgejo.romaine.life/x:main: not found'})), null);
  assert.throws(() => taggedCommit('oras', 'main', [], answer({status: 1, stderr: 'Error: unauthorized'})), /unauthorized/);
  assert.throws(() => taggedCommit('oras', 'main', [], answer({stdout: '{}'})), /no org.opencontainers.image.revision/);
});

// A repository of two commits, each with the files the tree must hold; runs main() in it with
// docker and oras recorded, git and tar real.
function publish(t, mode, tagged, at = 'second', served = true) {
  const cwd = process.cwd(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-action-'));
  t.after(() => { process.chdir(cwd); fs.rmSync(dir, {recursive: true, force: true}); });
  process.chdir(dir);
  const git = (...args) => capture('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
  git('init', '-q');
  const commits = {};
  for (const name of ['first', 'second']) {
    for (const file of ['actions/home-cache/action.yml', 'suites/default/ci.yml', `${name}.txt`]) {
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, name);
    }
    git('add', '-A');
    git('commit', '-qm', name);
    commits[name] = git('rev-parse', 'HEAD');
  }
  const calls = [], trees = [];
  const exec = (cmd, args, options = {}) => {
    if (cmd === 'git' && args[0] === 'archive') return run(cmd, args, options);
    if (cmd === 'tar') {
      run(cmd, args, options);
      const tree = path.join(options.cwd, 'action');
      trees.push(fs.readdirSync(tree).sort());
      return;
    }
    calls.push([path.basename(cmd), args, options.input]);
    // oras pull unpacks the artifact's one layer, the folder action, into -o.
    if (path.basename(cmd) === 'oras' && args[0] === 'pull' && served) {
      const out = args[args.indexOf('-o') + 1];
      for (const file of ['actions/home-cache/action.yml', 'suites/default/ci.yml']) {
        fs.mkdirSync(path.join(out, 'action', path.dirname(file)), {recursive: true});
        fs.writeFileSync(path.join(out, 'action', file), 'x');
      }
    }
  };
  const read = (cmd, args) => {
    calls.push([path.basename(cmd), args]);
    if (cmd === 'docker') return 'f'.repeat(64);
    return JSON.stringify({digest: `sha256:${'d'.repeat(64)}`});
  };
  const spawn = (cmd, args, options) => {
    if (cmd === 'git') return spawnSync(cmd, args, options);
    calls.push([path.basename(cmd), args]);
    if (!tagged) return {status: 1, stdout: '', stderr: 'Error: not found'};
    return {status: 0, stdout: JSON.stringify({annotations: {'org.opencontainers.image.revision': commits[tagged]}}), stderr: ''};
  };
  let asked;
  const token = async aud => { asked = aud; return 'jwt'; };
  const env = {GITHUB_SHA: commits[at], RUNNER_TEMP: dir};
  return main(mode, env, {exec, read, spawn, token}).then(result => ({result, calls, trees, commits, asked}));
}

test('a push publishes the commit\'s tree and tags it main, signed in with the publish integration', async t => {
  const {result, calls, trees, commits, asked} = await publish(t, 'publish', 'first');
  assert.equal(result.moves, true);
  assert.deepEqual(trees, [['actions', 'first.txt', 'second.txt', 'suites']]);
  assert.deepEqual(calls[0], ['docker', ['create', orasImage]]);
  assert.equal(asked, audiences.actionPublish);
  const login = calls.find(([cmd, args]) => cmd === 'oras' && args[0] === 'login');
  assert.equal(login[2], 'jwt');
  assert.ok(login[1].includes('--registry-config'));
  const push = calls.find(([cmd, args]) => cmd === 'oras' && args[0] === 'push')[1];
  assert.ok(push.includes(`${artifact}:${commits.second}`));
  assert.ok(push.includes(artifactType));
  assert.ok(push.includes(`org.opencontainers.image.revision=${commits.second}`));
  assert.equal(push.at(-1), 'action');
  const tag = calls.find(([cmd, args]) => cmd === 'oras' && args[0] === 'tag');
  assert.deepEqual(tag.slice(0, 2), ['oras', ['tag', '--registry-config', login[1][2], `${artifact}@sha256:${'d'.repeat(64)}`, 'main']]);
  // Then reads what it published back signed in to nothing, as the runner will.
  const pull = calls.at(-1)[1];
  assert.equal(pull[0], 'pull');
  assert.notEqual(pull[2], login[1][2]);
  assert.equal(pull.at(-1), `${artifact}@sha256:${'d'.repeat(64)}`);
});

test('an older commit finishing late is published by its commit, and main stays', async t => {
  const {result, calls} = await publish(t, 'publish', 'second', 'first');
  assert.equal(result.moves, false);
  assert.ok(calls.some(([cmd, args]) => cmd === 'oras' && args[0] === 'push'));
  assert.ok(!calls.some(([cmd, args]) => cmd === 'oras' && args[0] === 'tag'));
});

test('a plan signs in to nothing and pushes nothing', async t => {
  const {result, calls, asked} = await publish(t, 'plan', null);
  assert.equal(result.moves, true);
  assert.equal(asked, undefined);
  assert.ok(!calls.some(([cmd, args]) => cmd === 'oras' && ['login', 'push', 'tag'].includes(args[0])));
});

test('a plan reads the published main back anonymously', async t => {
  const {calls} = await publish(t, 'plan', 'first');
  assert.equal(calls.at(-1)[1][0], 'pull');
  assert.equal(calls.at(-1)[1].at(-1), `${artifact}:main`);
});

test('a publish whose artifact, read anonymously, lacks the files fails', async t => {
  await assert.rejects(publish(t, 'publish', 'first', 'second', false), /read anonymously, has no action\/actions\/home-cache\/action\.yml/);
});
