import test from 'node:test';
import assert from 'node:assert/strict';
import {rustTargets} from '../layout.mjs';
import {releasePlan} from '../release/plan.mjs';
import {resolve} from '../topics.mjs';

const wasm = 'wasm32-unknown-unknown';
const manifest = values => `[package]\nname = "fzt-browser"\nversion = "0.1.0"\n\n[package.metadata.pipeline-templates.targets.${wasm}]\n${values}\n`;

test('rust-build-wasm builds wasm32-unknown-unknown on Linux, with its standard library from rustup', () => {
  const cfg = resolve({suites: ['rust', 'release']}, ['release-rust', 'rust-build-wasm'], 'romaine-life/fzt-browser');
  assert.deepEqual(cfg.release.rustTargets, [{target: wasm}]);
  const [part] = releasePlan(cfg).matrix.include;
  assert.deepEqual(part, {id: `rust-${wasm}`, toolchain: 'rust', target: wasm, installTarget: wasm, features: '', noDefault: false, runner: 'ubuntu-latest'});
});

test("a WebAssembly target's file is the .wasm name its module publishes under, and only that target takes one", () => {
  assert.deepEqual(rustTargets([{target: wasm}], manifest('file = "fzt.wasm"')), [{target: wasm, file: 'fzt.wasm'}]);
  assert.deepEqual(rustTargets([{target: wasm}], manifest('features = ["page"]')), [{target: wasm, features: ['page']}]);
  for (const file of ['"fzt.js"', '"dist/fzt.wasm"', '"../fzt.wasm"', '".wasm"', '1']) {
    assert.throws(() => rustTargets([{target: wasm}], manifest(`file = ${file}`)), /file is the name a wasm32-unknown-unknown module publishes under/, file);
  }
  const linux = '[package]\nname = "tool"\n\n[package.metadata.pipeline-templates.targets.x86_64-unknown-linux-gnu]\nfile = "tool.wasm"\n';
  assert.throws(() => rustTargets([{target: 'x86_64-unknown-linux-gnu'}], linux), /file is the name a wasm32-unknown-unknown module/, 'a program publishes under its platform, never a file');
  assert.throws(() => rustTargets([{target: wasm}], manifest('name = "fzt.wasm"')), /values take package, features, noDefaultFeatures, glibc and file/);
});
