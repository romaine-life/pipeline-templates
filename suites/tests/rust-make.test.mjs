// ordos (ATT-55): its build makes files with programs beyond cargo (music-core's model through uv,
// browser-test's Linux file through cargo-zigbuild), Cargo.toml's `make = true`, so the jobs that
// build it set up uv and put zig and cargo-zigbuild on PATH, on Windows as on Linux.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {tools} from '../tools.mjs';
import {layout, rustMakes, rustPublishesPdb} from '../layout.mjs';
import {releasePlan} from '../release/plan.mjs';
import {assign} from '../release/group.mjs';
import {makes} from '../rust/group.mjs';
import {makeTools, pathKey} from '../rust/environment.mjs';
import {suites} from '../lib.mjs';

const ordos = `[package]
name = "ordos"
version = "0.1.0"

[package.metadata.pipeline-templates]
go = true
pdb = true
make = true
`;
const files = map => file => map[file] ?? null;
const workflow = file => YAML.parse(fs.readFileSync(path.join(suites, file), 'utf8'));
const stepIndex = (steps, match) => steps.findIndex(step => Object.entries(match).every(([key, value]) => step[key] === value));

test("zig and cargo-zigbuild are pinned for Windows beside Linux, the Linux pins unchanged", () => {
  for (const name of ['zig', 'cargoZigbuild']) {
    const {linux, win32} = tools[name];
    assert.equal(linux[0], win32[0], `${name}: one version on both`);
    assert.match(win32[2], /^[0-9a-f]{64}$/, `${name}: a SHA-256`);
    assert.match(win32[1], /^https:\/\/artifacts\.home\.romaine\.life\/pypi\/pypi\/simple\/[a-z0-9-]+\/[^/]+-win_amd64\.whl$/, `${name}: PyPI's Windows wheel through Artifact Keeper`);
    // A wheel is a zip read whole (Windows' tar reads zips), its program found inside it.
    assert.equal(win32[4], true, name);
    assert.match(win32[3], /^package\/.+\.exe$/, name);
  }
  assert.deepEqual(tools.zig.linux, ['0.17.0', 'https://artifacts.home.romaine.life/pypi/pypi/simple/ziglang/ziglang-0.17.0.post0-py3-none-manylinux_2_12_x86_64.manylinux2010_x86_64.musllinux_1_1_x86_64.whl', 'c9528d6a2cdf56a701bb8cafbc9967f59d88ecc8bb42b87ec2f9693418f69ce3', 'package/ziglang/zig', true]);
  assert.deepEqual(tools.cargoZigbuild.linux, ['0.24.0', 'https://artifacts.home.romaine.life/general/github/rust-cross/cargo-zigbuild/releases/download/v0.24.0/cargo-zigbuild-x86_64-unknown-linux-musl.tar.xz', '52be2cb85ad3875682564a29bac1832b2ab3db68b1c504765c92d5249cc9b96f', 'cargo-zigbuild-x86_64-unknown-linux-musl/cargo-zigbuild']);
});

test("a Rust build makes files when its Cargo.toml says make = true, and only then", () => {
  assert.equal(rustMakes(ordos), true);
  assert.equal(rustMakes('[workspace]\n[workspace.metadata.pipeline-templates]\nmake = true\n'), true);
  // Flag by flag, either table: a workspace's own table never hides the package's (as merge-queue reads go).
  const both = '[workspace]\n[workspace.metadata.pipeline-templates]\npdb = true\n\n[package]\nname = "ordos"\n[package.metadata.pipeline-templates]\nmake = true\n';
  assert.equal(rustMakes(both), true);
  assert.equal(rustPublishesPdb(both), true);
  for (const text of [null, '[package]\nname = "tuner"\n', '[package]\nname = "a"\n[package.metadata.pipeline-templates]\nmake = false\n']) assert.equal(rustMakes(text), false);
  assert.throws(() => rustMakes('[package]\nname = "a"\n[package.metadata.pipeline-templates]\nmake = "uv"\n'), /make is true or false/);
  const read = files({'Cargo.toml': ordos, 'go.mod': 'module x\n'});
  assert.equal(layout({suites: ['rust']}, 'romaine-life/ordos', {read}).rust.make, true);
  assert.equal(layout({suites: ['release'], release: {toolchains: ['rust']}}, 'romaine-life/ordos', {read}).rust.make, true);
  assert.equal(layout({suites: ['go']}, 'romaine-life/ordos', {read}).rust, undefined);
  assert.equal(layout({suites: ['rust']}, 'romaine-life/tuner', {read: files({'Cargo.toml': '[package]\nname = "tuner"\n'})}).rust, undefined);
});

test("a making release part says so, the prebuild's runner sets up uv for it, and no other part's entry changes", () => {
  const windows = 'x86_64-pc-windows-msvc';
  const parts = cfg => releasePlan(cfg).matrix.include;
  const [part] = parts({rust: {go: true, make: true}, release: {toolchains: ['rust'], rustTargets: [{target: windows}]}});
  assert.equal(part.make, true);
  const [plain] = parts({release: {toolchains: ['rust'], rustTargets: [{target: windows}]}});
  assert.equal('make' in plain, false);
  const build = (id, extra = {}) => ({id, toolchain: 'rust', runner: 'windows-latest', target: windows, features: '', noDefault: false, ...extra});
  const tuner = {member: {repo: 'o/tuner'}, release: {parts: [build(`rust-${windows}`)], fingerprint: 'ft', rust: 'stable'}};
  const world = {member: {repo: 'o/ordos'}, release: {parts: [build(`rust-${windows}`, {make: true})], fingerprint: 'fo', rust: 'stable'}};
  const {runners} = assign([tuner, world]);
  assert.deepEqual([runners.windows.make, runners.linux.make], [true, false]);
  assert.equal(assign([tuner]).runners.windows.make, false);
});

test("the jobs that build a making repository set up uv before the build", () => {
  const release = workflow('release/ci.yml');
  for (const job of ['build', 'check-build']) {
    const steps = release.jobs[job].steps, uv = stepIndex(steps, {uses: './_ci/actions/setup-uv'});
    assert.equal(steps[uv].if, "matrix.toolchain == 'python' || matrix.make", job);
    assert.ok(uv < stepIndex(steps, {run: 'node _ci/suites/release/build.mjs'}), job);
  }
  const group = workflow('default/group.yml');
  for (const platform of ['linux', 'windows']) {
    const steps = group.jobs[`rust-${platform}`].steps, uv = stepIndex(steps, {uses: './_ci/actions/setup-uv'});
    assert.equal(steps[uv].if, "steps.prepare.outputs.make == 'true'", platform);
    assert.ok(stepIndex(steps, {id: 'prepare'}) < uv && uv < stepIndex(steps, {run: `node _ci/suites/rust/group.mjs test ${platform}`}), platform);
  }
  const prebuild = workflow('release/group.yml');
  for (const platform of ['linux', 'windows']) {
    assert.equal(prebuild.jobs.plan.outputs[`${platform}-make`], `\${{ steps.plan.outputs.${platform}-make }}`);
    const steps = prebuild.jobs[`build-${platform}`].steps, uv = stepIndex(steps, {uses: './_ci/actions/setup-uv'});
    assert.equal(steps[uv].if, `needs.plan.outputs.${platform}-make == 'true'`, platform);
    assert.ok(uv < stepIndex(steps, {run: `node _ci/suites/release/group.mjs build ${platform}`}), platform);
  }
  // The rust suite's test jobs set uv up for every repository already.
  const rust = workflow('rust/ci.yml');
  for (const job of ['check-test-linux', 'check-test-windows', 'check-services']) {
    const steps = rust.jobs[job].steps, uv = stepIndex(steps, {uses: './_ci/actions/setup-uv'});
    assert.ok(uv > 0 && steps[uv].if === undefined, job);
    assert.ok(uv < stepIndex(steps, {run: 'node _ci/suites/rust/test.mjs'}), job);
  }
});

test("a group test knows a making workspace, and makeTools puts zig and cargo-zigbuild first on PATH", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-make-'));
  const saved = Object.fromEntries(['CI_TOOL_ZIG', 'CI_TOOL_CARGOZIGBUILD', 'CI_CACHE_ROOT'].map(key => [key, process.env[key]]));
  try {
    const at = (name, manifest) => { const dir = path.join(tmp, name); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'Cargo.toml'), manifest); return {repo: `o/${name}`, root: '', dir}; };
    const tuner = at('tuner', '[package]\nname = "tuner"\n'), world = at('ordos', ordos);
    assert.equal(makes([tuner]), false);
    assert.equal(makes([tuner, world]), true);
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
