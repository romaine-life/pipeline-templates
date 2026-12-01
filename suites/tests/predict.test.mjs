import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {parseArguments, predict} from '../release/predict.mjs';
import {suites} from '../lib.mjs';

// A repository whose commits are made in order, each a map of files written over the last; the
// commit ids, in order.
function repository(steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'predict-'));
  const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {cwd: dir, encoding: 'utf8'}); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main');
  const commits = steps.map((files, i) => {
    for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); }
    git('add', '.'); git('commit', '-qm', `step ${i}`);
    return git('rev-parse', 'HEAD');
  });
  return {dir, commits, checkout: sha => git('checkout', '-q', sha), remove: () => fs.rmSync(dir, {recursive: true, force: true})};
}
const goReleaser = 'version: 2\nbuilds:\n  - id: app\n    main: ./cmd/app\n    binary: "app-{{ .Os }}-{{ .Arch }}"\n    targets: [windows_amd64_v1]\n    ldflags: "-X main.version={{ .Env.VERSION }}"\n';
const app = {'go.mod': 'module example.com/app\n\ngo 1.26.1\n', '.goreleaser.yaml': goReleaser, 'cmd/app/main.go': 'package main\n\nvar version string\n\nfunc main() { println(version) }\n', 'README.md': '# App\n'};
const appTopics = ['ci-go', 'ci-release', 'release-go', 'app'];

test('a merge releases when what its release reads changed since the latest release, at the next tag of its series', async () => {
  const repo = repository([app, {'README.md': '# App\n\nMore.\n'}, {'cmd/app/main.go': 'package main\n\nvar version string\n\nfunc main() { println(version, 1) }\n'}]);
  try {
    const tags = [{name: 'v0.2.4', sha: repo.commits[0]}, {name: 'v0.2.3', sha: repo.commits[0]}, {name: 'other-v9.9.9', sha: repo.commits[0]}];
    // Documentation alone since v0.2.4: no release, though it would take v0.2.5.
    repo.checkout(repo.commits[1]);
    const docs = await predict({dir: repo.dir, repository: 'test/app', topics: appTopics, tags});
    assert.equal(docs.releases, false);
    assert.equal(docs.tag, 'v0.2.5');
    assert.deepEqual(docs.base, {tag: 'v0.2.4', sha: repo.commits[0]});
    assert.equal(docs.commit, repo.commits[1]);
    // Code changed: it releases, as an app with one Linux Go part and no image or external part.
    repo.checkout(repo.commits[2]);
    const code = await predict({dir: repo.dir, repository: 'test/app', topics: appTopics, tags});
    assert.equal(code.releases, true);
    assert.equal(code.tag, 'v0.2.5');
    assert.deepEqual([code.module, code.app, code.image, code.local, code.external], [false, true, '', true, []]);
    assert.deepEqual(code.parts.map(part => [part.id, part.toolchain, part.runner]), [['go', 'go', 'ubuntu-latest']]);
    // --latest names the release compared with when the newest tag wasn't published.
    const older = await predict({dir: repo.dir, repository: 'test/app', topics: appTopics, tags: [...tags, {name: 'v0.2.5', sha: repo.commits[2]}], latest: 'v0.2.4'});
    assert.deepEqual([older.releases, older.tag, older.base.tag], [true, 'v0.2.6', 'v0.2.4']);
    // The newest tag at this commit: nothing changed since.
    const tagged = await predict({dir: repo.dir, repository: 'test/app', topics: appTopics, tags: [...tags, {name: 'v0.2.5', sha: repo.commits[2]}]});
    assert.deepEqual([tagged.releases, tagged.tag], [false, 'v0.2.6']);
  } finally { repo.remove(); }
});

test('a first release reads the whole tree, a module plans no build, and a repository off the release suite releases nothing', async () => {
  const repo = repository([{'go.mod': 'module example.com/lib\n\ngo 1.26.1\n', 'lib.go': 'package lib\n\nconst X = 1\n'}]);
  try {
    const first = await predict({dir: repo.dir, repository: 'test/lib', topics: ['ci-go', 'ci-release', 'release-module'], tags: []});
    assert.deepEqual([first.releases, first.tag, first.base, first.module, first.parts, first.local], [true, 'v0.1.0', null, true, [], false]);
    const none = await predict({dir: repo.dir, repository: 'test/lib', topics: ['ci-go'], tags: []});
    assert.deepEqual([none.releases, none.tag], [false, null]);
    assert.match(none.why, /release suite/);
  } finally { repo.remove(); }
});

test('predict refuses a latest release it has no tag for, and a tag whose commit it lacks', async () => {
  const repo = repository([app]);
  try {
    await assert.rejects(predict({dir: repo.dir, repository: 'test/app', topics: appTopics, tags: [], latest: 'v1.0.0'}), /isn't among the tags/);
    await assert.rejects(predict({dir: repo.dir, repository: 'test/app', topics: appTopics, tags: [{name: 'v0.1.0', sha: 'a'.repeat(40)}]}), /isn't in the checkout/);
    await assert.rejects(predict({dir: repo.dir, repository: 'nope', topics: appTopics, tags: []}), /owner\/name/);
  } finally { repo.remove(); }
});

test('predict.mjs prints its answer from the command line, the tags read from a file', () => {
  const repo = repository([app]);
  try {
    const tags = path.join(repo.dir, '..', `${path.basename(repo.dir)}-tags.json`);
    fs.writeFileSync(tags, JSON.stringify([{name: 'v0.1.0', sha: repo.commits[0]}]));
    try {
      assert.equal(parseArguments(['--dir', repo.dir, '--repo', 'test/app', '--topics', appTopics.join(','), '--tags', tags]).tags.length, 1);
      assert.throws(() => parseArguments(['--dir', repo.dir]), /--repo is required/);
      const result = spawnSync(process.execPath, [path.join(suites, 'release', 'predict.mjs'), '--dir', repo.dir, '--repo', 'test/app', '--topics', appTopics.join(','), '--tags', tags], {encoding: 'utf8'});
      assert.equal(result.status, 0, result.stderr);
      const answer = JSON.parse(result.stdout);
      assert.deepEqual([answer.version, answer.releases, answer.tag, answer.commit], [1, false, 'v0.1.1', repo.commits[0]]);
    } finally { fs.rmSync(tags, {force: true}); }
  } finally { repo.remove(); }
});
