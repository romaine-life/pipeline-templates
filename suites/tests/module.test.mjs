import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {validate} from '../config.mjs';
import {resolve} from '../topics.mjs';
import {checkVariants} from '../fingerprints.mjs';
import {matrixOutput, releasePlan} from '../release/plan.mjs';
import {collectPrograms} from '../release/programs.mjs';

// A library, a Go module or a Cargo crate, releases its tag and source (release-module):
// nothing is built, so the asset protocol's matrix is empty and its build settings are refused.
test('release-module plans no build and refuses build settings', () => {
  for (const suite of ['go', 'rust']) {
    const entry = {suites: [suite, 'release'], topics: ['release-module']};
    validate(entry, 'test/lib');
    const plan = releasePlan(resolve(entry, entry.topics));
    assert.deepEqual(plan.matrix.include, []);
    assert.equal(plan.local, false);
    assert.throws(() => validate({...entry, topics: [...entry.topics, `release-${suite}`]}, 'test/lib'),
      {message: 'release.module tags a library (Go module or Cargo crate) and publishes its source, with at most its cluster image; it builds nothing else'});
  }
});

test('an empty plan reaches the workflow as one placeholder entry, so its jobs exist and skip', () => {
  const plan = releasePlan({suites: ['go', 'release'], release: {module: true}});
  assert.deepEqual(JSON.parse(matrixOutput(plan.matrix)), {include: [{toolchain: 'none', runner: 'ubuntu-latest'}]});
  const built = {include: [{toolchain: 'go', target: 'linux-amd64'}]};
  assert.deepEqual(JSON.parse(matrixOutput(built)), built);
});

test('a module may join its cluster image, and nothing else', () => {
  const entry = {suites: ['cluster-service', 'go', 'release'], topics: ['cluster-image', 'release-module']};
  validate(entry, 'test/lib');
  assert.throws(() => validate({suites: ['go', 'release'], topics: ['release-module', 'web-image']}, 'test/lib'), /at most its cluster image/);
});

test("a module's joined cluster image is a PR check, reuse included", () => {
  const module = {suites: ['cluster-service', 'release'], cluster: {image: 'forgejo.romaine.life/romaine-life/lib'}, release: {module: true, image: 'cluster'}};
  assert.ok(checkVariants('cluster-service', module).some(c => c.check === 'cluster-service.image'));
  const joined = {suites: ['cluster-service', 'release'], cluster: {image: 'forgejo.romaine.life/romaine-life/app'}, release: {toolchains: ['go'], image: 'cluster'}};
  assert.ok(!checkVariants('cluster-service', joined).some(c => c.check === 'cluster-service.image'));
});

// A module with a joined cluster image builds the Linux programs that image's pod stages from
// its release (spotify-player's session, ORD-23), and no other target.
test("a module with a cluster image builds its pod's Linux programs, and no other", () => {
  const entry = {suites: ['cluster-service', 'rust', 'release'], topics: ['cluster-image', 'release-module', 'rust-build-linux-amd64']};
  validate(entry, 'test/lib');
  assert.deepEqual(releasePlan(resolve(entry, entry.topics)).matrix.include, []);
  assert.throws(() => validate({...entry, topics: ['cluster-image', 'release-module', 'rust-build-windows-amd64']}, 'test/lib'), /only for its cluster image's pod/);
  assert.throws(() => validate({suites: ['rust', 'release'], topics: ['release-module', 'rust-build-linux-amd64']}, 'test/lib'), /only for its cluster image's pod/);
});

test("a module's programs move under their platform names, and a build leaving none fails", () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'programs-'));
  fs.writeFileSync(path.join(dist, 'image.txt'), 'x');
  const before = new Set(fs.readdirSync(dist));
  fs.writeFileSync(path.join(dist, 'spotify_player_session-x86_64-unknown-linux-gnu'), 'elf');
  assert.deepEqual(collectPrograms('x86_64-unknown-linux-gnu', before, dist), ['spotify_player_session-linux-amd64']);
  assert.ok(fs.existsSync(path.join(dist, 'programs', 'spotify_player_session-linux-amd64')));
  assert.ok(fs.existsSync(path.join(dist, 'image.txt')));
  assert.throws(() => collectPrograms('x86_64-unknown-linux-gnu', new Set(fs.readdirSync(dist)), dist), /left no program/);
  fs.rmSync(dist, {recursive: true, force: true});
});
