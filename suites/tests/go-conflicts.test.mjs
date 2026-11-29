import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {compareGo, compareVersions, mergeUp, settleGoMod, unionGoSum} from '../go/conflicts.mjs';

test('module versions order as semver, pseudo-versions included', () => {
  assert.ok(compareVersions('v0.1.10', 'v0.1.9') > 0);
  assert.ok(compareVersions('v1.2.0', 'v1.2.0-rc.1') > 0);
  assert.ok(compareVersions('v0.0.0-20261128010203-abcdefabcdef', 'v0.0.0-20261127010203-abcdefabcdef') > 0);
  assert.ok(compareVersions('v1.2.4-0.20261128010203-abcdefabcdef', 'v1.2.3') > 0);
  assert.equal(compareVersions('v2.0.0+incompatible', 'v2.0.0'), 0);
  assert.throws(() => compareVersions('latest', 'v1.0.0'), /not a module version/);
  assert.ok(compareGo('1.24.1', '1.24.0') > 0);
  assert.ok(compareGo('1.24.0', '1.24rc1') > 0);
  assert.ok(compareGo('1.24rc1', '1.24') > 0);
  assert.ok(compareGo('go1.25.0', 'go1.24.9') > 0);
});

const mod = (requires, extra = '') => `module github.com/romaine-life/app\n\ngo 1.24.0\n${extra}\nrequire (\n${
  Object.entries(requires).map(([p, v]) => `\t${p} ${v}\n`).join('')})\n`;

test('a go.mod both sides changed keeps each module at the newer version', () => {
  const base = mod({'github.com/romaine-life/fzt': 'v0.1.4', 'github.com/romaine-life/auth': 'v0.2.0', 'golang.org/x/sys': 'v0.30.0'});
  // The PR took fzt v0.1.6 and added logline; the take-up took fzt v0.1.5 and auth v0.2.1.
  const ours = mod({'github.com/romaine-life/fzt': 'v0.1.6', 'github.com/romaine-life/auth': 'v0.2.0', 'github.com/romaine-life/logline': 'v0.1.0', 'golang.org/x/sys': 'v0.30.0'});
  const theirs = mod({'github.com/romaine-life/fzt': 'v0.1.5', 'github.com/romaine-life/auth': 'v0.2.1', 'golang.org/x/sys': 'v0.30.0'});
  assert.deepEqual(settleGoMod(base, ours, theirs).edits,
    ['-require=github.com/romaine-life/fzt@v0.1.6', '-require=github.com/romaine-life/logline@v0.1.0']);
  // The take-up got further than the PR: main's version stands.
  const ahead = mod({'github.com/romaine-life/fzt': 'v0.1.7', 'github.com/romaine-life/auth': 'v0.2.0', 'golang.org/x/sys': 'v0.30.0'});
  assert.deepEqual(settleGoMod(base, ours, ahead).edits, ['-require=github.com/romaine-life/logline@v0.1.0']);
});

test('what only the PR dropped is dropped, and go and toolchain take the newer', () => {
  const base = mod({'a.example/x': 'v1.0.0', 'a.example/y': 'v1.0.0'});
  const ours = mod({'a.example/x': 'v1.1.0'}).replace('go 1.24.0', 'go 1.25.0\n\ntoolchain go1.25.1');
  const theirs = mod({'a.example/x': 'v1.0.1', 'a.example/y': 'v1.0.0'});
  assert.deepEqual(settleGoMod(base, ours, theirs).edits,
    ['-require=a.example/x@v1.1.0', '-droprequire=a.example/y', '-go=1.25.0', '-toolchain=go1.25.1']);
  // Main moved y on: the PR's drop is kept out, and tidy decides whether y is still needed.
  assert.deepEqual(settleGoMod(base, ours, mod({'a.example/x': 'v1.0.1', 'a.example/y': 'v1.0.2'})).edits.includes('-droprequire=a.example/y'), false);
});

test("a PR that changes go.mod's other directives isn't settled", () => {
  const base = mod({'a.example/x': 'v1.0.0'});
  const ours = mod({'a.example/x': 'v1.1.0'}, '\nreplace a.example/x => ../x\n');
  assert.match(settleGoMod(base, ours, mod({'a.example/x': 'v1.0.1'})).error, /other than require, go and toolchain/);
  // Both sides made the same replace: nothing between them to settle.
  assert.deepEqual(settleGoMod(base, ours, mod({'a.example/x': 'v1.0.1'}, '\nreplace a.example/x => ../x\n')).edits, ['-require=a.example/x@v1.1.0']);
});

test('go.sum keeps both sides once each', () => {
  assert.equal(unionGoSum('b h1:2\na h1:1\n', 'a h1:1\nc h1:3\n'), 'a h1:1\nb h1:2\nc h1:3\n');
});

// A repository whose PR and default branch each took a different fzt, as the take-up and a
// PR needing a new release do, merged up with real git and a stand-in for go.
function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-up-'));
  const remote = path.join(root, 'remote.git'), work = path.join(root, 'work');
  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], {cwd, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(root, 'init', '--bare', remote);
  git(root, 'clone', remote, work);
  const commit = (files, message) => {
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(work, file), text);
    git(work, 'add', '-A');
    git(work, 'commit', '-m', message);
  };
  const sum = v => `github.com/romaine-life/fzt ${v} h1:${v}=\ngithub.com/romaine-life/fzt ${v}/go.mod h1:${v}=\n`;
  commit({'go.mod': mod({'github.com/romaine-life/fzt': 'v0.1.4'}), 'go.sum': sum('v0.1.4'), 'main.go': 'package main\n'}, 'start');
  git(work, 'push', 'origin', 'HEAD:refs/heads/main');
  git(work, 'checkout', '-b', 'feature');
  return {root, remote, work, git, commit, sum};
}

async function runMergeUp(work, number, head, {pr} = {}) {
  process.env.GITHUB_SERVER_URL = 'https://f';
  process.env.GITHUB_REPOSITORY = 'o/r';
  process.env.GITHUB_RUN_NUMBER = '9';
  const statuses = [], goCalls = [];
  const info = {state: 'open', head: {sha: head, ref: 'feature', repo_id: 1}, base: {ref: 'main', repo_id: 1}, ...pr};
  const cwd = process.cwd();
  process.chdir(work);
  try {
    const outcome = await mergeUp({number, head, token: 'k', env: {...process.env, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 't', GIT_CONFIG_KEY_1: 'user.email', GIT_CONFIG_VALUE_1: 't@t'}},
      {call: async () => info, send: async (url, body) => statuses.push([url, body]), go: args => goCalls.push(args)});
    return {outcome, statuses, goCalls};
  } finally {
    process.chdir(cwd);
  }
}

test('a PR that took a newer module than the default branch is merged up and pushed', async () => {
  const {root, remote, work, git, commit, sum} = repository();
  try {
    commit({'go.mod': mod({'github.com/romaine-life/fzt': 'v0.1.6'}), 'go.sum': sum('v0.1.6'), 'main.go': 'package main\n\nfunc main() {}\n'}, 'needs fzt v0.1.6');
    git(work, 'push', 'origin', 'HEAD:refs/heads/feature');
    const head = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '-b', 'take-up', 'origin/main');
    commit({'go.mod': mod({'github.com/romaine-life/fzt': 'v0.1.5'}), 'go.sum': sum('v0.1.5')}, 'Take Go dependencies');
    git(work, 'push', 'origin', 'HEAD:refs/heads/main');
    git(work, 'checkout', 'main');
    git(work, 'reset', '--hard', 'take-up');
    const {outcome, statuses, goCalls} = await runMergeUp(work, 7, head);
    assert.equal(outcome, 'merged');
    assert.deepEqual(statuses, []);
    assert.deepEqual(goCalls, [['mod', 'edit', '-require=github.com/romaine-life/fzt@v0.1.6'], ['mod', 'tidy']]);
    const pushed = git(remote, 'rev-parse', 'refs/heads/feature');
    assert.equal(git(remote, 'rev-parse', `${pushed}^1`), head);
    assert.equal(git(remote, 'rev-parse', `${pushed}^2`), git(remote, 'rev-parse', 'refs/heads/main'));
    assert.match(git(remote, 'show', `${pushed}:go.sum`), /v0\.1\.5 h1.*\n[\s\S]*v0\.1\.6 h1/);
    assert.equal(git(remote, 'show', `${pushed}:main.go`), 'package main\n\nfunc main() {}');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('a conflict outside go.mod and go.sum is written to the head, and nothing is pushed', async () => {
  const {root, remote, work, git, commit, sum} = repository();
  try {
    commit({'go.mod': mod({'github.com/romaine-life/fzt': 'v0.1.6'}), 'go.sum': sum('v0.1.6'), 'main.go': 'package main // feature\n'}, 'feature');
    git(work, 'push', 'origin', 'HEAD:refs/heads/feature');
    const head = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '-b', 'other', 'origin/main');
    commit({'go.mod': mod({'github.com/romaine-life/fzt': 'v0.1.5'}), 'main.go': 'package main // main\n'}, 'main');
    git(work, 'push', 'origin', 'HEAD:refs/heads/main');
    const {outcome, statuses, goCalls} = await runMergeUp(work, 7, head);
    assert.equal(outcome, 'failed');
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0][0], `https://f/api/v1/repos/o/r/statuses/${head}`);
    assert.deepEqual(statuses[0][1], {state: 'failure', context: 'go.mod merge', description: 'conflicts in main.go too, not only go.mod and go.sum', target_url: 'https://f/o/r/actions/runs/9'});
    assert.deepEqual(goCalls, []);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feature'), head);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('a PR that moved since merge-queue judged it, or closed, is left alone', async () => {
  const {root, work, git} = repository();
  try {
    const head = git(work, 'rev-parse', 'HEAD');
    assert.equal((await runMergeUp(work, 7, head, {pr: {head: {sha: 'f'.repeat(40), ref: 'feature', repo_id: 1}}})).outcome, 'moved');
    assert.equal((await runMergeUp(work, 7, head, {pr: {state: 'closed'}})).outcome, 'moved');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
