// PIPT-135: the group test's member clones are kept per copy and moved to each run's commits, so an
// unchanged member keeps its folder and its files' times, and cargo finds it fresh.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {cloneDir, keepClones, pruneClones, syncRepositories} from '../rust/members.mjs';
import {makeWorkspace} from '../rust/world-workspace.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {cwd, encoding: 'utf8'}).trim();
const old = new Date('2020-01-01T00:00:00Z');
const mtime = file => fs.statSync(file).mtimeMs;
const text = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); // as git's autocrlf leaves it on Windows
const quiet = async work => { const log = console.log; console.log = () => {}; try { return await work(); } finally { console.log = log; } };

// Upstream repositories in tmp/upstream/<owner>/<name>, each a commit per call to commit().
function upstream(tmp) {
  const at = repo => path.join(tmp, 'upstream', ...repo.split('/'));
  return {
    url: repo => at(repo),
    commit(repo, files) {
      const dir = at(repo);
      if (!fs.existsSync(dir)) { fs.mkdirSync(dir, {recursive: true}); git(dir, 'init', '-q'); }
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true});
        if (text === null) fs.rmSync(path.join(dir, file)); else fs.writeFileSync(path.join(dir, file), text);
      }
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'c');
      return git(dir, 'rev-parse', 'HEAD');
    },
  };
}

test("a kept clone moves to the run's commit, writing only the files that changed", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-members-'));
  try {
    const up = upstream(tmp), root = path.join(tmp, 'kept');
    const first = up.commit('ix/roles', {'Cargo.toml': '[package]\nname = "roles"\n', 'src/lib.rs': 'pub fn a() {}\n', 'src/b.rs': 'pub fn b() {}\n'});
    await quiet(() => syncRepositories([{repo: 'ix/roles', sha: first}], {root, url: up.url}));
    const dir = cloneDir(root, 'ix/roles'), file = name => path.join(dir, ...name.split('/'));
    assert.equal(git(dir, 'rev-parse', 'HEAD'), first);
    for (const name of ['Cargo.toml', 'src/lib.rs', 'src/b.rs']) fs.utimesSync(file(name), old, old);
    // What a run leaves: its world workspace's manifest put back with its time (world-workspace.mjs),
    // a file a build wrote, an ignored one.
    const manifest = fs.readFileSync(file('Cargo.toml'));
    fs.writeFileSync(file('Cargo.toml'), 'rewritten');
    fs.writeFileSync(file('Cargo.toml'), manifest);
    fs.utimesSync(file('Cargo.toml'), old, old);
    fs.writeFileSync(file('src/generated.rs'), '');
    const second = up.commit('ix/roles', {'src/b.rs': 'pub fn b() { }\n'});
    await quiet(() => syncRepositories([{repo: 'ix/roles', sha: second}], {root, url: up.url}));
    assert.equal(git(dir, 'rev-parse', 'HEAD'), second);
    assert.equal(mtime(file('src/lib.rs')), old.getTime(), 'an unchanged file keeps its time');
    assert.equal(mtime(file('Cargo.toml')), old.getTime(), 'a file put back as it was keeps its time');
    assert.ok(mtime(file('src/b.rs')) > old.getTime(), 'a changed file is written');
    assert.equal(text(file('src/b.rs')), 'pub fn b() { }\n');
    assert.equal(fs.existsSync(file('src/generated.rs')), false, "what the last run added goes");
    // A member left changed by a run killed before its end is put back by checkout.
    fs.writeFileSync(file('src/lib.rs'), 'broken');
    const logs = [];
    const log = console.log; console.log = line => logs.push(line);
    try { await syncRepositories([{repo: 'ix/roles', sha: second}], {root, url: () => path.join(tmp, 'nowhere')}); }
    finally { console.log = log; }
    assert.equal(text(file('src/lib.rs')), 'pub fn a() {}\n');
    assert.match(logs.join('\n'), /^kept ix\/roles at [0-9a-f]{12} \(/m, 'a clone already at the commit fetches nothing');
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

test("a kept clone that can't reach its commit is removed, never left at another", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-members-gone-'));
  try {
    const up = upstream(tmp), root = path.join(tmp, 'kept');
    const first = up.commit('ix/kb', {'Cargo.toml': '[package]\nname = "kb"\n'});
    await quiet(() => syncRepositories([{repo: 'ix/kb', sha: first}], {root, url: up.url}));
    await assert.rejects(quiet(() => syncRepositories([{repo: 'ix/kb', sha: 'f'.repeat(40)}], {root, url: up.url})), /ix\/kb/);
    assert.equal(fs.existsSync(cloneDir(root, 'ix/kb')), false);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

test("a repository the run doesn't fetch leaves the kept folder, and so does a killed run's workspace", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-members-prune-'));
  try {
    const up = upstream(tmp), root = path.join(tmp, 'kept');
    const shas = Object.fromEntries(['ix/a', 'ix/b', 'other/c'].map(repo => [repo, up.commit(repo, {'Cargo.toml': `# ${repo}\n`})]));
    await quiet(() => syncRepositories(Object.entries(shas).map(([repo, sha]) => ({repo, sha})), {root, url: up.url}));
    const base = path.join(root, '_group');
    fs.writeFileSync(path.join(base, 'Cargo.toml'), '[workspace]\n');
    fs.mkdirSync(path.join(base, 'world-pin', 'stand-ins'), {recursive: true});
    const fetched = await quiet(() => keepClones(root, async fetch => { await fetch([{repo: 'ix/a', sha: shas['ix/a']}], {root, url: up.url}); }));
    assert.deepEqual([...fetched], ['ix/a']);
    assert.deepEqual(fs.readdirSync(base), ['ix']);
    assert.deepEqual(fs.readdirSync(path.join(base, 'ix')), ['a']);
    assert.deepEqual(pruneClones(root, ['ix/a']), []);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

// A manifest world-workspace.mjs rewrites keeps a time cargo has seen, and goes back as it was.
test("the members' workspace keeps each manifest's time, and puts each back with it", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-members-times-'));
  try {
    const repo = path.join(tmp, '_group', 'ix', 'music'), dir = path.join(tmp, '_group');
    fs.mkdirSync(path.join(repo, 'core'), {recursive: true});
    const root = path.join(repo, 'Cargo.toml'), core = path.join(repo, 'core', 'Cargo.toml');
    fs.writeFileSync(root, '[workspace]\nmembers = ["core"]\n\n[workspace.package]\nversion = "1.0.0"\n');
    fs.writeFileSync(core, '[package]\nname = "core"\nversion.workspace = true\n');
    const older = new Date('2019-01-01T00:00:00Z');
    fs.utimesSync(root, old, old);
    fs.utimesSync(core, older, older);
    const restore = makeWorkspace(dir, [{repo: 'ix/music', root: repo, packages: [core]}], {lock: 'version = 4\n'});
    assert.match(fs.readFileSync(core, 'utf8'), /version = "1\.0\.0"/);
    assert.equal(mtime(core), old.getTime(), "a rewritten manifest is as new as its workspace root, which it took settings from");
    assert.equal(fs.existsSync(root), false, 'the virtual root is set aside');
    restore();
    assert.equal(fs.readFileSync(core, 'utf8'), '[package]\nname = "core"\nversion.workspace = true\n');
    assert.equal(mtime(core), older.getTime());
    assert.equal(mtime(root), old.getTime());
    assert.equal(fs.existsSync(path.join(dir, 'Cargo.toml')), false);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

// A batch whose other platform failed is cancelled before it puts the manifests back; the next run
// gives each manifest it rewrote, unchanged since, its time back.
test("manifests a cancelled run left rewritten get their times back after the next checkout", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-members-cancel-'));
  try {
    const up = upstream(tmp), root = path.join(tmp, 'kept');
    const sha = up.commit('ix/music', {'Cargo.toml': '[workspace]\nmembers = ["core"]\n\n[workspace.package]\nversion = "1.0.0"\n', 'core/Cargo.toml': '[package]\nname = "core"\nversion.workspace = true\n', 'core/src/lib.rs': ''});
    const fetchAll = fetch => fetch([{repo: 'ix/music', sha}], {root, url: up.url});
    await quiet(() => keepClones(root, fetchAll));
    const repo = cloneDir(root, 'ix/music'), core = path.join(repo, 'core', 'Cargo.toml'), top = path.join(repo, 'Cargo.toml');
    for (const file of [core, top]) fs.utimesSync(file, old, old);
    makeWorkspace(path.join(root, '_group'), [{repo: 'ix/music', root: repo, packages: [core]}], {lock: 'version = 4\n'}); // never restored
    assert.equal(fs.existsSync(top), false);
    const logs = [];
    const log = console.log; console.log = line => logs.push(line);
    try { await keepClones(root, fetchAll); } finally { console.log = log; }
    assert.match(text(core), /version\.workspace = true/, 'the checkout put the manifest back');
    assert.equal(mtime(core), old.getTime());
    assert.equal(mtime(top), old.getTime());
    assert.match(logs.at(-1), /2 of 2 manifests a cancelled run left given their times back/);
    assert.equal(fs.existsSync(path.join(root, '_group', '.member-workspace-times.json')), false);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});
