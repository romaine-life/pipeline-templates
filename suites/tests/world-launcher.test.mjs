import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {lay, launcherFile, launcherOf} from '../world-launcher.mjs';
import {parseGroup} from '../go/group.mjs';
import {declaresWorld} from '../world.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);

test("a world build's launcher comes from the group, else from the commit's trailer", () => {
  const group = JSON.stringify({launcher: {repo: 'ordos/launcher', sha: sha(1)}});
  assert.deepEqual(launcherOf({group, message: `World batch 30\n\nWorld-Launcher: ordos/launcher@${sha(2)}\n`}), {repo: 'ordos/launcher', sha: sha(1), from: 'the group'});
  assert.deepEqual(launcherOf({group: '{"version":3}', message: `Landing\n\nWorld-Launcher: ordos/launcher@${sha(2)}\n`}), {repo: 'ordos/launcher', sha: sha(2), from: "the commit's World-Launcher trailer"});
  assert.equal(launcherOf({group: '', message: 'Bump the lock\n'}), null);
  assert.equal(launcherOf({message: 'World-Launcher: ordos/launcher@abc'}), null, 'only a full commit id');
});

test('the group input may name a launcher, as owner/name and a full commit', () => {
  const group = {version: 3, repo: 'ordos/ordos', sha: sha(1), libraries: [{repo: 'ordos/goos', sha: sha(2), module: 'forgejo.romaine.life/ordos/goos#goos', dir: '', kind: 'cargo'}],
    members: [{repo: 'ordos/ordos', sha: sha(1), topics: [], modules: [{path: 'forgejo.romaine.life/ordos/ordos#ordos', dir: '', kind: 'cargo', root: ''}]}]};
  assert.deepEqual(parseGroup(JSON.stringify({...group, launcher: {repo: 'ordos/launcher', sha: sha(3)}})).launcher, {repo: 'ordos/launcher', sha: sha(3)});
  assert.throws(() => parseGroup(JSON.stringify({...group, launcher: {repo: 'launcher', sha: sha(3)}})), /launcher repo/);
  assert.throws(() => parseGroup(JSON.stringify({...group, launcher: {repo: 'ordos/launcher', sha: 'main'}})), /launcher sha/);
  assert.throws(() => parseGroup(JSON.stringify({...group, launcher: {repo: 'ordos/launcher', sha: sha(3), branch: 'x'}})), /unknown field branch/);
});

test('a launcher declares its world by naming the root, as the root declares it with true', () => {
  assert.equal(declaresWorld('[package]\nname = "ordos"\n[package.metadata.anvil]\nworld = "ordos/ordos"\n'), true);
  assert.equal(declaresWorld('[package]\nname = "ordos"\n[package.metadata.anvil]\nworld = "ix/ix"\n'), true);
  assert.equal(declaresWorld('[package]\nname = "ordos"\n[package.metadata.anvil]\nworld = true\n'), true);
  assert.equal(declaresWorld('[package]\nname = "kb"\n[package.metadata.anvil]\nworld = "nope"\n'), false);
});

// A launcher repository and a root checkout holding only its lock, as git makes them.
function repos(launcherFiles) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'world-launcher-'));
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8'}).trim();
  const launcher = path.join(tmp, 'launcher'), root = path.join(tmp, 'root');
  for (const [dir, files] of [[launcher, launcherFiles], [root, {'Cargo.lock': 'version = 4\n'}]]) {
    for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); }
    git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  }
  return {tmp, launcher, root, head: git(launcher, 'rev-parse', 'HEAD'), status: () => git(root, 'status', '--porcelain')};
}

test("the launcher's tree is laid beside the root's lock, and the root's checkout keeps its own commit", () => {
  const r = repos({'Cargo.toml': '[package]\nname = "ordos"\n', 'build.rs': 'fn main() {}\n', 'at-app.toml': 'schema = 1\n', 'res/icon.ico': 'icon'});
  try {
    const files = lay({repo: 'ordos/launcher', sha: r.head}, r.root, {store: path.join(r.tmp, 'store'), url: () => pathToFileURL(r.launcher).href, log: () => {}});
    assert.deepEqual(files.sort(), ['Cargo.toml', 'at-app.toml', 'build.rs', 'res/icon.ico']);
    assert.equal(fs.readFileSync(path.join(r.root, 'Cargo.lock'), 'utf8'), 'version = 4\n');
    assert.equal(fs.readFileSync(path.join(r.root, 'res', 'icon.ico'), 'utf8'), 'icon');
    assert.match(r.status(), /^\?\? /m, "the root's own commit is untouched: the launcher's files are the build's, untracked");
    assert.doesNotMatch(r.status(), /Cargo\.lock/);
    // A later step reads a file as the launcher's commit has it, whatever the build changed since.
    fs.writeFileSync(path.join(r.root, 'at-app.toml'), 'changed by a step\n');
    assert.equal(launcherFile('at-app.toml', path.join(r.tmp, 'store')), 'schema = 1\n');
    assert.equal(launcherFile('nope.toml', path.join(r.tmp, 'store')), null);
    assert.equal(launcherFile('at-app.toml', path.join(r.tmp, 'none')), null);
  } finally { fs.rmSync(r.tmp, {recursive: true, force: true}); }
});

test('a launcher that commits a Cargo.lock, or has no Cargo.toml, is refused', () => {
  for (const [files, refusal] of [[{'Cargo.toml': '[package]\n', 'Cargo.lock': 'x'}, /commits a Cargo\.lock/], [{'README.md': 'x'}, /no Cargo\.toml/]]) {
    const r = repos(files);
    try { assert.throws(() => lay({repo: 'ordos/launcher', sha: r.head}, r.root, {store: path.join(r.tmp, 'store'), url: () => pathToFileURL(r.launcher).href, log: () => {}}), refusal); }
    finally { fs.rmSync(r.tmp, {recursive: true, force: true}); }
  }
});

test('every world job lays the launcher in right after the suite, before anything reads the tree', () => {
  for (const file of ['default/group.yml', 'release/ci.yml']) {
    const workflow = YAML.parse(fs.readFileSync(path.join(suites, file), 'utf8'));
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const steps = (job.steps || []).map(step => step.uses || step.run), suite = steps.indexOf('./_ci/actions/suite');
      // reused-checks publishes the scope's records and reads no tree.
      if (suite < 0 || name === 'reused-checks') continue;
      assert.equal(steps[suite + 1], './_ci/actions/world-launcher', `${file} ${name}`);
      assert.equal(job['enable-openid-connect'], true, `${file} ${name} mints the launcher's read token`);
    }
  }
});
