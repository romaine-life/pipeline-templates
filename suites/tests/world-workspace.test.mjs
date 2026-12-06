import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import TOML from '@iarna/toml';
import {inlineManifest, makeWorkspace, sharedSettings, workspaceManifest} from '../rust/world-workspace.mjs';

const slash = file => file.split(path.sep).join('/');

test("a package's manifest takes in what it inherited from its workspace, and no [workspace] of its own", () => {
  const root = path.resolve(os.tmpdir(), 'window'), pkg = path.join(root, 'rio-vt');
  const shared = sharedSettings(TOML.parse(`[workspace]
members = ["rio-vt"]
[workspace.package]
version = "0.3.0"
edition = "2024"
readme = "README.md"
[workspace.dependencies]
serde = { version = "1", features = ["derive"] }
log = "0.4"
sugarloaf = { path = "sugarloaf" }
[workspace.lints.clippy]
all = "deny"
`), root);
  const out = inlineManifest(TOML.parse(`[package]
name = "rio-vt"
version.workspace = true
edition.workspace = true
readme.workspace = true
workspace = ".."
[dependencies]
serde = { workspace = true, features = ["rc"], optional = true }
log.workspace = true
sugarloaf.workspace = true
[target.'cfg(windows)'.dev-dependencies]
log = { workspace = true }
[lints]
workspace = true
`), shared, pkg);
  assert.deepEqual(out.package, {name: 'rio-vt', version: '0.3.0', edition: '2024', readme: '../README.md'});
  assert.deepEqual(out.dependencies.serde, {version: '1', features: ['derive', 'rc'], optional: true});
  assert.deepEqual(out.dependencies.log, {version: '0.4'});
  assert.deepEqual(out.dependencies.sugarloaf, {path: slash(path.join(root, 'sugarloaf'))});
  assert.deepEqual(out.target['cfg(windows)']['dev-dependencies'].log, {version: '0.4'});
  assert.deepEqual(out.lints, {clippy: {all: 'deny'}});
  assert.equal(out.workspace, undefined);
  assert.throws(() => inlineManifest({package: {name: 'x'}, dependencies: {nope: {workspace: true}}}, shared, pkg, 'window x'), /window x: nope takes its workspace's entry, which has none/);
});

test("the members' clones become one workspace, and restore puts every manifest back", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'world-workspace-'));
  try {
    const dir = path.join(tmp, '_group'), write = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); };
    // A package that is its own workspace root, and a virtual workspace of two packages.
    write('ordos/kb/Cargo.toml', '[package]\nname = "kb"\nversion = "0.1.0"\n\n[workspace]\nmembers = ["."]\n');
    write('ordos/strip/Cargo.toml', '[workspace]\nmembers = ["a", "b"]\n[workspace.package]\nversion = "0.2.0"\n');
    write('ordos/strip/a/Cargo.toml', '[package]\nname = "strip-a"\nversion.workspace = true\n');
    write('ordos/strip/b/Cargo.toml', '[package]\nname = "strip-b"\nversion = "0.2.0"\n');
    const before = file => fs.readFileSync(path.join(dir, file), 'utf8');
    const originals = Object.fromEntries(['ordos/kb/Cargo.toml', 'ordos/strip/Cargo.toml', 'ordos/strip/a/Cargo.toml'].map(file => [file, before(file)]));
    const restore = makeWorkspace(dir, [
      {repo: 'ordos/kb', root: path.join(dir, 'ordos/kb'), packages: [path.join(dir, 'ordos/kb/Cargo.toml')]},
      {repo: 'ordos/strip', root: path.join(dir, 'ordos/strip'), packages: [path.join(dir, 'ordos/strip/a/Cargo.toml'), path.join(dir, 'ordos/strip/b/Cargo.toml')]},
    ], {lock: 'version = 4\n', config: '[target.x86_64-pc-windows-msvc]\nrustflags = ["-C", "target-feature=+crt-static"]\n'});
    assert.deepEqual(TOML.parse(before('Cargo.toml')).workspace.members, ['ordos/kb', 'ordos/strip/a', 'ordos/strip/b']);
    assert.equal(before('Cargo.lock'), 'version = 4\n');
    assert.match(before('.cargo/config.toml'), /crt-static/);
    assert.equal(TOML.parse(before('ordos/kb/Cargo.toml')).workspace, undefined);
    assert.equal(TOML.parse(before('ordos/strip/a/Cargo.toml')).package.version, '0.2.0');
    assert.ok(!fs.existsSync(path.join(dir, 'ordos/strip/Cargo.toml')), "a virtual root's manifest is set aside");
    restore();
    for (const [file, text] of Object.entries(originals)) assert.equal(before(file), text, file);
    for (const file of ['Cargo.toml', 'Cargo.lock', '.cargo/config.toml', 'ordos/strip/Cargo.toml.member-workspace']) assert.ok(!fs.existsSync(path.join(dir, file)), file);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

test("the workspace's members are paths from its folder, each once", () => {
  const dir = path.resolve(os.tmpdir(), '_group');
  assert.equal(workspaceManifest(dir, [path.join(dir, 'ordos', 'kb'), path.join(dir, 'ordos', 'kb')]), '# A world batch\'s members, tested as one workspace (pipeline-templates rust/world-workspace.mjs).\n[workspace]\nresolver = "2"\nmembers = [\n  "ordos/kb",\n]\n');
});
