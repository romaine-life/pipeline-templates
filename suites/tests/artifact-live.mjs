// pipeline-templates' own CI (artifact-upload, artifact-download): suites/artifacts.mjs against the
// runner's real artifact service, which only a run has. `upload` keeps three folders as artifacts
// through the script (two over a block each, so they go up in several, kept at the same time, and
// one with a subfolder) and reads each back through the API as prior-build.mjs downloads; `check
// <dir>` compares what
// forgejo/download-artifact@v4, a later job's step, unpacked there, both runners' uploads.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {unzipSync} from 'fflate';
import {artifactClient, blockSize, zipFolder} from '../artifacts.mjs';
import {request} from '../lib.mjs';
import {waitingFetch} from '../../actions/waiting-fetch.js';

// The same bytes in every job: a SHA-256 chain from the file's name.
function bytes(name, size) {
  const out = Buffer.alloc(size);
  let block = crypto.createHash('sha256').update(name).digest();
  for (let at = 0; at < size; at += block.length) { block.copy(out, at); block = crypto.createHash('sha256').update(block).digest(); }
  return out;
}
// What each platform's upload job keeps.
const artifactsOf = platform => ({
  [`artifact-live-${platform}-large`]: {'tool.exe': bytes(`${platform}-tool`, blockSize + 12345)},
  // As large as -large, other bytes: kept at the same time as it (below).
  [`artifact-live-${platform}-twin`]: {'tool.exe': bytes(`${platform}-twin`, blockSize + 12345)},
  [`artifact-live-${platform}-nested`]: {'a.txt': Buffer.from('first\n'), 'folder/b.dll': bytes(`${platform}-b`, 4096)},
});
const write = (dir, files) => { for (const [name, data] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true}); fs.writeFileSync(path.join(dir, name), data); } };
const same = (files, read) => { for (const [name, data] of Object.entries(files)) assert.ok(Buffer.from(read(name)).equals(data), `${name} came back different`); };

const [command, where] = process.argv.slice(2);
if (command === 'upload') {
  const artifacts = artifactsOf(process.env.RUNNER_OS === 'Windows' ? 'windows' : 'linux');
  const client = artifactClient(), api = `${process.env.GITHUB_SERVER_URL}/api/v1/repos/${process.env.GITHUB_REPOSITORY}`;
  const zips = Object.fromEntries(Object.entries(artifacts).map(([name, files]) => {
    const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'artifact-live-'));
    write(dir, files);
    return [name, zipFolder(dir)];
  }));
  // -large and -twin go up at once, and every block of both is up before either is finalized:
  // their first blocks have one length, so were their block ids not each upload's own, Forgejo
  // would hold one block for both, and one artifact would read back with the other's bytes.
  const pair = Object.keys(zips).filter(name => /-(large|twin)$/.test(name));
  let up = 0, release;
  const both = new Promise(resolve => { release = resolve; });
  const blocksUp = async () => { if (++up === pair.length) release(); await both; };
  for (const [name, id] of await Promise.all(pair.map(async name => [name, await client.upload(name, zips[name], 1, {blocksUp})]))) console.log(`kept ${name} as artifact ${id}, at the same time as the other`);
  for (const name of Object.keys(zips).filter(name => !pair.includes(name))) console.log(`kept ${name} as artifact ${await client.upload(name, zips[name], 1)}`);
  const listed = await request(`${api}/actions/runs/${process.env.GITHUB_RUN_ID}/artifacts`);
  for (const [name, files] of Object.entries(artifacts)) {
    const artifact = listed.find(entry => entry.name === name);
    assert.ok(artifact, `${name} isn't among the run's artifacts: ${listed.map(entry => entry.name).join(', ')}`);
    const response = await waitingFetch(`${api}/actions/artifacts/${artifact.id}/zip`, {headers: {Authorization: `token ${process.env.TOKEN}`}, timeout: 120000});
    assert.equal(response.status, 200, `${name}'s zip: HTTP ${response.status}`);
    const unzipped = unzipSync(new Uint8Array(await response.arrayBuffer()));
    assert.deepEqual(Object.keys(unzipped).filter(entry => !entry.endsWith('/')).sort(), Object.keys(files).sort());
    same(files, entry => unzipped[entry]);
    console.log(`${name}: read back through the API, ${Object.keys(files).length} files as kept, expiring ${artifact.expires_at}`);
  }
} else if (command === 'check') {
  for (const [name, files] of Object.entries({...artifactsOf('linux'), ...artifactsOf('windows')})) {
    same(files, entry => fs.readFileSync(path.join(where, name, entry)));
    console.log(`${name}: forgejo/download-artifact unpacked it as kept`);
  }
} else throw new Error('artifact-live.mjs upload | check <dir>');
