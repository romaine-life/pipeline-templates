// zig and cargo-zigbuild: a Linux glibc-floor build's alone since browser-test's Linux driver left
// the world (ORD-84). (rust-make.test.mjs held these beside ordos's `make = true`, the flag that set
// up uv for a world build that made music-core's model; the world's build makes nothing, ORD-97.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {tools} from '../tools.mjs';
import {rustPublishesPdb} from '../layout.mjs';
import {makeTools, pathKey} from '../rust/environment.mjs';

test("zig and cargo-zigbuild are pinned for Linux alone, the Linux pins unchanged", () => {
  // Nothing builds through zig on Windows: its one use there was ordos making browser-test's
  // Linux driver (ORD-84).
  for (const name of ['zig', 'cargoZigbuild']) assert.equal(tools[name].win32, undefined, name);
  assert.deepEqual(tools.zig.linux, ['0.17.0', 'https://artifacts.home.romaine.life/pypi/pypi/simple/ziglang/ziglang-0.17.0.post0-py3-none-manylinux_2_12_x86_64.manylinux2010_x86_64.musllinux_1_1_x86_64.whl', 'c9528d6a2cdf56a701bb8cafbc9967f59d88ecc8bb42b87ec2f9693418f69ce3', 'package/ziglang/zig', true]);
  assert.deepEqual(tools.cargoZigbuild.linux, ['0.24.0', 'https://artifacts.home.romaine.life/general/github/rust-cross/cargo-zigbuild/releases/download/v0.24.0/cargo-zigbuild-x86_64-unknown-linux-musl.tar.xz', '52be2cb85ad3875682564a29bac1832b2ab3db68b1c504765c92d5249cc9b96f', 'cargo-zigbuild-x86_64-unknown-linux-musl/cargo-zigbuild']);
});

test("a Rust flag is read flag by flag from either table: a workspace's own never hides the package's", () => {
  const both = '[workspace]\n[workspace.metadata.pipeline-templates]\npdb = true\n\n[package]\nname = "ordos"\n[package.metadata.pipeline-templates]\ngo = true\n';
  assert.equal(rustPublishesPdb(both), true);
  for (const text of [null, '[package]\nname = "tuner"\n']) assert.equal(rustPublishesPdb(text), false);
  assert.throws(() => rustPublishesPdb('[package]\nname = "a"\n[package.metadata.pipeline-templates]\npdb = "yes"\n'), /pdb is true or false/);
});

test("makeTools puts zig and cargo-zigbuild first on PATH for a zigbuild", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-zig-'));
  const saved = Object.fromEntries(['CI_TOOL_ZIG', 'CI_TOOL_CARGOZIGBUILD', 'CI_CACHE_ROOT'].map(key => [key, process.env[key]]));
  try {
    // A local tool is named by CI_TOOL_<NAME> (tools.mjs), so nothing is fetched here.
    const zig = path.join(tmp, 'zig', 'zig'), zigbuild = path.join(tmp, 'zigbuild', 'cargo-zigbuild');
    Object.assign(process.env, {CI_TOOL_ZIG: zig, CI_TOOL_CARGOZIGBUILD: zigbuild, CI_CACHE_ROOT: path.join(tmp, 'cache')});
    const env = {PATH: 'before'};
    const set = await makeTools(env);
    assert.equal(env.PATH, [path.dirname(zig), path.dirname(zigbuild), 'before'].join(path.delimiter));
    assert.equal(env.CARGO_ZIGBUILD_CACHE_DIR, path.join(tmp, 'cache', 'cargo-zigbuild'));
    assert.deepEqual(set, {PATH: env.PATH, CARGO_ZIGBUILD_CACHE_DIR: env.CARGO_ZIGBUILD_CACHE_DIR});
    // Windows names it Path, and the group test's copy of the environment keeps that name: the
    // tools go first on that one, with no PATH beside it (PIPT-106).
    const windows = {Path: 'before'};
    await makeTools(windows, 'win32');
    assert.deepEqual(Object.keys(windows).filter(key => key.toUpperCase() === 'PATH'), ['Path']);
    assert.equal(windows.Path, [path.dirname(zig), path.dirname(zigbuild), 'before'].join(path.delimiter));
    assert.equal(pathKey({Path: 'x'}, 'linux'), 'PATH');
    assert.equal(pathKey({}, 'win32'), 'PATH');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
