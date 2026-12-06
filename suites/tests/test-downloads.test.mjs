import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {testDownloadEnvironment} from '../rust/downloads.mjs';

const libmpv = {
  url: 'https://artifacts.home.romaine.life/general/mpv.7z',
  sha256: 'c13f26bdca62e5e52990dbc82920e05734d7922889acc48c38b8a1c5da6b8f9c',
  extract: 'libmpv-2.dll',
  destination: 'dist/libmpv-2.dll',
};
const shows = {release: {toolchains: ['rust'], rustTargets: [{target: 'x86_64-pc-windows-msvc'}], dependencies: [libmpv]}};

// The environment it gives the tests, with each download recorded with the target it was for.
async function recorded(cfg, platform, env = {Path: 'C:\\Windows'}) {
  const downloads = [];
  const result = await testDownloadEnvironment(cfg, {platform, env, download: async kind => downloads.push({kind, target: env.RELEASE_TARGET})});
  return {result, downloads, env};
}

test('Linux tests get no downloads', async () => {
  assert.deepEqual(await recorded(shows, 'linux'), {result: {}, downloads: [], env: {Path: 'C:\\Windows'}});
});

test('a release with no Windows target, or nothing to download, gives Windows tests nothing', async () => {
  const linuxOnly = {release: {...shows.release, rustTargets: [{target: 'x86_64-unknown-linux-gnu'}]}};
  assert.deepEqual((await recorded(linuxOnly, 'win32')).downloads, []);
  assert.deepEqual((await recorded({release: {...shows.release, dependencies: []}}, 'win32')).result, {});
  assert.deepEqual((await recorded({}, 'win32')).result, {});
});

test("Windows tests get the release's Windows downloads first on Windows' own Path", async () => {
  const {result, downloads, env} = await recorded(shows, 'win32');
  assert.deepEqual(downloads, [{kind: 'rust', target: 'x86_64-pc-windows-msvc'}]);
  // Windows' variable is Path: a PATH written beside it would hide the job's own (PIPT-106).
  assert.deepEqual(Object.keys(result), ['Path']);
  assert.equal(result.Path, `${path.resolve('dist')};C:\\Windows`);
  assert.equal(env.RELEASE_TARGET, undefined, 'the release target is put back');
});
