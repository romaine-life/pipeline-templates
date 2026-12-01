import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {unzipSync} from 'fflate';
import {artifactClient, backendIDs, blockID, blockSize, retried, zipFolder} from '../artifacts.mjs';
import {hash} from '../lib.mjs';

const jwt = claims => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const token = jwt({scp: 'Actions.ExampleScope Actions.Results:41:97'});

test('the runtime token names the run and job an artifact belongs to', () => {
  assert.deepEqual(backendIDs(token), {workflowRunBackendId: '41', workflowJobRunBackendId: '97'});
  assert.throws(() => backendIDs(jwt({scp: 'Actions.ExampleScope'})), /names no Actions.Results/);
  assert.throws(() => backendIDs('opaque'), /no JWT/);
});

test("a folder's files go up as one zip, in blocks, then its block list, then finalized with its size and SHA-256", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-'));
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'app.exe'), Buffer.alloc(blockSize + 10, 7));
    fs.writeFileSync(path.join(dir, 'sub', 'notes.txt'), 'notes');
    const zip = zipFolder(dir, 0);
    assert.deepEqual(Object.keys(unzipSync(zip)).sort(), ['app.exe', 'sub/notes.txt']);
    const calls = [];
    const send = async (address, options) => {
      const url = new URL(address);
      calls.push({url, options});
      if (url.pathname.endsWith('/CreateArtifact')) return new Response(JSON.stringify({ok: true, signedUploadUrl: 'https://forgejo.test/twirp/up/UploadArtifact?sig=s&expires=e&artifactName=x&taskID=97&artifactID=5'}));
      if (url.pathname.endsWith('/FinalizeArtifact')) return new Response(JSON.stringify({ok: true, artifactId: '5'}));
      return new Response('', {status: 201});
    };
    const client = artifactClient({env: {ACTIONS_RUNTIME_TOKEN: token, ACTIONS_RESULTS_URL: 'https://forgejo.test/'}, send, now: () => Date.parse('2026-12-01T00:00:00Z'), random: () => 'upload-one'});
    assert.equal(await client.upload('prebuilt-o.a-go', zip, 3), '5');
    const [create, first, second, list, finalize] = calls;
    assert.equal(create.url.href, 'https://forgejo.test/twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact');
    assert.equal(create.options.headers.Authorization, `Bearer ${token}`);
    assert.deepEqual(JSON.parse(create.options.body), {workflowRunBackendId: '41', workflowJobRunBackendId: '97', name: 'prebuilt-o.a-go', version: 4, expiresAt: '2026-12-04T01:00:00.000Z'});
    // Two blocks, each a PUT to the signed address with its id, carrying the zip's bytes in order.
    for (const [i, block] of [first, second].entries()) {
      assert.equal(block.options.method, 'PUT');
      assert.deepEqual([block.url.searchParams.get('sig'), block.url.searchParams.get('comp'), block.url.searchParams.get('blockid')], ['s', 'block', blockID('upload-one', i)]);
      assert.equal(block.options.headers?.Authorization, undefined);
    }
    assert.ok(Buffer.concat([first.options.body, second.options.body]).equals(zip));
    assert.equal(list.url.searchParams.get('comp'), 'blocklist');
    assert.match(list.options.body, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<BlockList><Latest>[^<]+<\/Latest><Latest>[^<]+<\/Latest><\/BlockList>$/);
    assert.deepEqual(JSON.parse(finalize.options.body), {workflowRunBackendId: '41', workflowJobRunBackendId: '97', name: 'prebuilt-o.a-go', size: String(zip.length), hash: `sha256:${hash(zip)}`});
    // A refusal says what the service answered.
    const refusing = artifactClient({env: {ACTIONS_RUNTIME_TOKEN: token, ACTIONS_RUNTIME_URL: 'https://forgejo.test/'}, send: async () => new Response('quota exceeded', {status: 413})});
    await assert.rejects(refusing.upload('x', zip, 1), /CreateArtifact: HTTP 413: quota exceeded/);
    await assert.rejects(client.upload('../x', zip, 1), /isn't plain/);
    assert.throws(() => artifactClient({env: {}}), /ACTIONS_RUNTIME_TOKEN/);
    fs.rmSync(path.join(dir, 'app.exe')); fs.rmSync(path.join(dir, 'sub'), {recursive: true});
    assert.throws(() => zipFolder(dir), /holds no files/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test("each upload's block ids carry a random prefix of its own, one length for every block of it", async () => {
  const seen = [];
  const send = async (address, options) => {
    const url = new URL(address);
    if (url.pathname.endsWith('/CreateArtifact')) return new Response(JSON.stringify({ok: true, signedUploadUrl: `https://forgejo.test/up?artifactName=${JSON.parse(options.body).name}`}));
    if (url.pathname.endsWith('/FinalizeArtifact')) return new Response(JSON.stringify({ok: true, artifactId: '1'}));
    if (url.searchParams.get('comp') === 'block') seen.push([url.searchParams.get('artifactName'), url.searchParams.get('blockid')]);
    return new Response('', {status: 201});
  };
  const client = artifactClient({env: {ACTIONS_RUNTIME_TOKEN: token, ACTIONS_RESULTS_URL: 'https://forgejo.test/'}, send});
  const zip = Buffer.alloc(2 * blockSize + 1, 1);
  await Promise.all([client.upload('a', zip, 1), client.upload('b', zip, 1)]);
  const of = name => seen.filter(([artifact]) => artifact === name).map(([, id]) => id);
  assert.equal(of('a').length, 3);
  assert.equal(new Set(of('a').map(id => id.length)).size, 1, 'one length within an upload');
  assert.equal(new Set([...of('a'), ...of('b')]).size, 6, 'no two blocks of the two uploads share an id');
  assert.notEqual(blockID('x', 1), blockID('y', 1));
});

test('a transient failure is tried again after a growing pause; an answer that refuses is not', async () => {
  const pauses = [], calls = [];
  const answers = [new Response('busy', {status: 503}), 'network', new Response('slow down', {status: 429}), new Response(JSON.stringify({ok: true, signedUploadUrl: 'https://forgejo.test/up'}))];
  const send = async (address, options) => {
    const url = new URL(address);
    calls.push(url.pathname.split('/').pop());
    if (url.pathname.endsWith('/CreateArtifact')) { const next = answers.shift(); if (next === 'network') throw new TypeError('fetch failed'); return next; }
    if (url.pathname.endsWith('/FinalizeArtifact')) return new Response(JSON.stringify({ok: true, artifactId: '7'}));
    return new Response('', {status: 201});
  };
  const client = artifactClient({env: {ACTIONS_RUNTIME_TOKEN: token, ACTIONS_RESULTS_URL: 'https://forgejo.test/'}, send, pause: async ms => { pauses.push(ms); }, log: () => {}});
  assert.equal(await client.upload('a', Buffer.from('zip'), 1), '7');
  assert.deepEqual(pauses, [2000, 4000, 8000]);
  assert.deepEqual(calls.filter(call => call === 'CreateArtifact').length, 4);
  // Four tries at most, and none after a 4xx.
  let tries = 0;
  await assert.rejects(retried('x', async () => { tries++; throw Object.assign(new Error('HTTP 502'), {status: 502}); }, {pause: async () => {}, log: () => {}}), /HTTP 502/);
  assert.equal(tries, 4);
  tries = 0;
  await assert.rejects(retried('x', async () => { tries++; throw Object.assign(new Error('HTTP 403'), {status: 403}); }, {pause: async () => {}, log: () => {}}), /HTTP 403/);
  assert.equal(tries, 1);
});

// Forgejo's artifact service as it keeps blocks (routers/api/actions/artifactsv4.go): one folder
// for the run, each block named by its length and id, the artifact merged at finalize from the
// blocks its list names.
function forgejoArtifacts() {
  const blocks = new Map(), lists = new Map(), kept = new Map();
  const send = async (address, options) => {
    const url = new URL(address);
    if (url.pathname.endsWith('/CreateArtifact')) { const {name} = JSON.parse(options.body); return new Response(JSON.stringify({ok: true, signedUploadUrl: `https://forgejo.test/up?artifactName=${name}`})); }
    if (url.pathname.endsWith('/FinalizeArtifact')) {
      const {name} = JSON.parse(options.body);
      kept.set(name, Buffer.concat(lists.get(name).map(id => blocks.get(id))));
      return new Response(JSON.stringify({ok: true, artifactId: name}));
    }
    const name = url.searchParams.get('artifactName'), body = Buffer.from(options.body);
    if (url.searchParams.get('comp') === 'block') blocks.set(`${body.length}-${url.searchParams.get('blockid')}`, body);
    else lists.set(name, [...String(options.body).matchAll(/<Latest>([^<]+)<\/Latest>/g)].map(([, id], i, all) => [...blocks.keys()].find(key => key.endsWith(`-${id}`) && (i < all.length - 1 ? key.startsWith(`${blockSize}-`) : true))));
    return new Response('', {status: 201});
  };
  return {send, kept};
}
// Two uploads of one size at once, every block of both up before either finalizes, as the live
// check (tests/artifact-live.mjs) and build-linux beside build-windows do.
async function twins(random) {
  const service = forgejoArtifacts();
  const client = artifactClient({env: {ACTIONS_RUNTIME_TOKEN: token, ACTIONS_RESULTS_URL: 'https://forgejo.test/'}, send: service.send, random});
  const a = Buffer.alloc(blockSize + 5, 1), b = Buffer.alloc(blockSize + 5, 2);
  let up = 0, release;
  const both = new Promise(resolve => { release = resolve; });
  const blocksUp = async () => { if (++up === 2) release(); await both; };
  await Promise.all([client.upload('a', a, 1, {blocksUp}), client.upload('b', b, 1, {blocksUp})]);
  return {a: service.kept.get('a').equals(a), b: service.kept.get('b').equals(b)};
}
test('two uploads at once in one run each keep their own bytes; with bare-number block ids they would not', async () => {
  assert.deepEqual(await twins(), {a: true, b: true});
  // What the live check guards against: an empty prefix is the old bare numbers.
  assert.notDeepEqual(await twins(() => ''), {a: true, b: true});
});
