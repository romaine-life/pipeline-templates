// A Rust build that stamps its components at run time (ordos) compiles without the release
// stamps, with the tag as RELEASE_TAG; any other build's compile keeps them (ORD-23).
import test from 'node:test';
import assert from 'node:assert/strict';
import {compileEnvironment, rustStampsAtRun} from '../layout.mjs';

const env = {VERSION: 'v0.1.8', BUILD_TIME: '1796400000', SOURCE_SHA: 'abc123', PATH: '/bin', GITHUB_REPOSITORY: 'ordos/ordos'};

test('a build that stamps at run time compiles with no release stamp, the tag as RELEASE_TAG', () => {
  assert.deepEqual(compileEnvironment(env, true), {PATH: '/bin', GITHUB_REPOSITORY: 'ordos/ordos', RELEASE_TAG: 'v0.1.8'});
  assert.equal(env.VERSION, 'v0.1.8', 'the environment it was given is left as it was');
});

test('any other build compiles with the stamps', () => {
  assert.equal(compileEnvironment(env, false), env);
});

test('the flag is Cargo.toml\'s pipeline-templates stamp-at-run', () => {
  assert.equal(rustStampsAtRun('[package.metadata.pipeline-templates]\nstamp-at-run = true\n'), true);
  assert.equal(rustStampsAtRun('[package.metadata.pipeline-templates]\nmake = true\n'), false);
  assert.throws(() => rustStampsAtRun('[package.metadata.pipeline-templates]\nstamp-at-run = "yes"\n'), /true or false/);
});
