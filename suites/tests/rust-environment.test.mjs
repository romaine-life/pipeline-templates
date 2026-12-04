import test from 'node:test';
import assert from 'node:assert/strict';
import {forgejoGitDependency, rustEnvironment} from '../rust/environment.mjs';

test('a Forgejo git dependency is fetched through git with the token, and nothing else changes', () => {
  const forgejo = 'source = "git+https://forgejo.romaine.life/nelsong6/shows.git?rev=cf0141b#cf0141b"';
  const env = rustEnvironment('t0k', forgejo);
  assert.equal(env.CARGO_NET_GIT_FETCH_WITH_CLI, 'true');
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://forgejo.romaine.life/.extraheader');
  assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from('x-access-token:t0k').toString('base64')}`);
  assert.deepEqual(rustEnvironment('t0k', 'source = "registry+https://github.com/rust-lang/crates.io-index"'), {});
  assert.throws(() => rustEnvironment('', forgejo), /PRIVATE_GIT_TOKEN/);
  // pull-request check gives it this PC's sign-in when the lock names one (check.mjs).
  assert.equal(forgejoGitDependency(forgejo), true);
  assert.equal(forgejoGitDependency('source = "registry+https://github.com/rust-lang/crates.io-index"'), false);
});

test("the token's sign-in comes after git settings the build was given, which stay (the prebuild's routes)", () => {
  const forgejo = 'source = "git+https://forgejo.romaine.life/romaine-life/logline?tag=v0.1.7#' + 'a'.repeat(40) + '"';
  Object.assign(process.env, {GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.file:///plans/logline.git.insteadOf', GIT_CONFIG_VALUE_0: 'https://forgejo.romaine.life/romaine-life/logline'});
  try {
    const env = rustEnvironment('t0k', forgejo);
    assert.deepEqual([env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_1, process.env.GIT_CONFIG_KEY_0], ['2', 'http.https://forgejo.romaine.life/.extraheader', 'url.file:///plans/logline.git.insteadOf']);
    // Twice is the same settings, not a second header.
    assert.equal(rustEnvironment('t0k', forgejo).GIT_CONFIG_COUNT, '2');
  } finally { for (const name of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'CARGO_NET_GIT_FETCH_WITH_CLI']) delete process.env[name]; }
});
