// A run's artifact uploaded from a script, speaking the runner's artifact protocol (the one
// forgejo/upload-artifact@v4 speaks) as pass-cache.mjs speaks the cache's, so one job can keep
// any number of artifacts, each named as it goes (release/group.mjs keeps one per app and part,
// MQ-11): a workflow step uploads one artifact, and a job's steps are fixed before it runs.
//
// The protocol (Forgejo's routers/api/actions/artifactsv4.go): CreateArtifact on the results
// service, signed in with the job's runtime token, answers a signed upload address; the zip goes
// there in blocks, then the list of blocks; FinalizeArtifact merges them, checking the zip's
// SHA-256. The run and job the artifact belongs to are the runtime token's own, which it names
// in its scp claim (Actions.Results:<run>:<job>), as @actions/artifact reads them. Downloads are
// the API's, as for any artifact (/actions/artifacts/<id>/zip, prior-build.mjs).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {zipSync} from 'fflate';
import {hash} from './lib.mjs';

const service = 'twirp/github.actions.results.api.v1.ArtifactService/';
// The blocks a zip goes up in, as @actions/artifact's upload sends them.
export const blockSize = 8 << 20;

// The run and job a runtime token is for, from its scp claim.
export function backendIDs(token) {
  let claims;
  try { claims = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')); }
  catch { throw new Error('the runtime token (ACTIONS_RUNTIME_TOKEN) is no JWT naming its run'); }
  const scope = String(claims.scp || '').split(' ').find(part => part.startsWith('Actions.Results:'));
  const [, run, job] = scope?.split(':') || [];
  if (!run || !job) throw new Error('the runtime token names no Actions.Results run and job: this runner keeps no artifacts from a script');
  return {workflowRunBackendId: run, workflowJobRunBackendId: job};
}

// The zip of a folder's files (dist/*, as upload-artifact's path keeps them): each file under its
// path from the folder, subfolders included.
export function zipFolder(dir, level = 1) {
  const files = {};
  const walk = rel => {
    for (const entry of fs.readdirSync(path.join(dir, rel), {withFileTypes: true})) {
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile()) files[name] = fs.readFileSync(path.join(dir, name));
    }
  };
  walk('');
  if (!Object.keys(files).length) throw new Error(`${dir} holds no files to keep`);
  return Buffer.from(zipSync(files, {level}));
}

// A block's id: a prefix of the upload's own, random, then the block's number, the same length
// for every block of the upload, as @actions/artifact names them. Forgejo keeps a run's blocks
// in one folder named by their ids and lengths, so ids that were bare numbers would let two
// uploads at once in one run (build-linux and build-windows) take each other's blocks.
export const blockID = (prefix, i) => Buffer.from(`${prefix}${String(i).padStart(6, '0')}`).toString('base64');

// A request tried again on what passes: no answer at all, 429, or a 5xx; a 4xx is the answer.
export const transient = status => status === undefined || status === 429 || status >= 500;
export async function retried(what, attempt, {tries = 4, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), log = console.log, first = 2000} = {}) {
  for (let n = 1; ; n++) {
    try { return await attempt(); }
    catch (error) {
      if (n >= tries || !transient(error.status)) throw error;
      const wait = first * 2 ** (n - 1);
      log(`${what} failed (${error.message}); trying again in ${wait / 1000}s`);
      await pause(wait);
    }
  }
}

export function artifactClient({env = process.env, send = fetch, now = Date.now, random = () => crypto.randomUUID(), pause, log} = {}) {
  const token = env.ACTIONS_RUNTIME_TOKEN, base = env.ACTIONS_RESULTS_URL || env.ACTIONS_RUNTIME_URL;
  if (!token || !base) throw new Error('keeping an artifact needs the runner\'s ACTIONS_RUNTIME_TOKEN and ACTIONS_RESULTS_URL');
  const root = new URL(base.endsWith('/') ? base : `${base}/`), ids = backendIDs(token);
  const failed = (message, status) => Object.assign(new Error(message), {status});
  const call = (method, body) => retried(`artifact ${method}`, async () => {
    const response = await send(new URL(service + method, root), {method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({...ids, ...body}), signal: AbortSignal.timeout(60000)});
    const text = await response.text();
    if (!response.ok) throw failed(`artifact ${method}: HTTP ${response.status}: ${text.slice(0, 300)}`, response.status);
    const answer = JSON.parse(text || '{}');
    if (answer.ok === false) throw failed(`artifact ${method} answered not ok`, 400);
    return answer;
  }, {pause, log});
  const put = (address, body, what) => retried(`artifact upload (${what})`, async () => {
    const response = await send(address, {method: 'PUT', headers: {'Content-Type': 'application/octet-stream'}, body, signal: AbortSignal.timeout(300000)});
    if (!response.ok) throw failed(`artifact upload (${what}): HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`, response.status);
  }, {pause, log});
  return {
    // One artifact: name, its zip's bytes, and how many days the run keeps it. Returns its id.
    // blocksUp, when given, is awaited once every block is up, before the list and finalize.
    async upload(name, zip, retentionDays, {blocksUp} = {}) {
      if (!/^[\w.+-]+$/.test(name)) throw new Error(`artifact name ${JSON.stringify(name)} isn't plain`);
      if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) throw new Error('retention is a whole number of days');
      // Forgejo keeps it the whole days until expiresAt, rounded down, so an hour past the last.
      const expiresAt = new Date(now() + retentionDays * 86400e3 + 3600e3).toISOString();
      const created = await call('CreateArtifact', {name, version: 4, expiresAt});
      if (typeof created.signedUploadUrl !== 'string') throw new Error('artifact CreateArtifact answered no upload address');
      const address = new URL(created.signedUploadUrl, root), blocks = [], prefix = random();
      for (let start = 0, i = 0; start < zip.length || i === 0; start += blockSize, i++) {
        const id = blockID(prefix, i), block = new URL(address);
        block.searchParams.set('comp', 'block');
        block.searchParams.set('blockid', id);
        await put(block, zip.subarray(start, start + blockSize), `block ${i}`);
        blocks.push(id);
      }
      await blocksUp?.();
      const list = new URL(address);
      list.searchParams.set('comp', 'blocklist');
      await put(list, `<?xml version="1.0" encoding="UTF-8"?>\n<BlockList>${blocks.map(id => `<Latest>${id}</Latest>`).join('')}</BlockList>`, 'block list');
      const done = await call('FinalizeArtifact', {name, size: String(zip.length), hash: `sha256:${hash(zip)}`});
      return done.artifactId;
    },
  };
}

// node suites/artifacts.mjs upload <name> <folder> <days>: one folder's files as one artifact.
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/suites/artifacts.mjs')) {
  const [command, name, dir, days] = process.argv.slice(2);
  if (command !== 'upload' || !name || !dir || !/^\d+$/.test(days || '')) throw new Error('artifacts.mjs upload <name> <folder> <days>');
  const id = await artifactClient().upload(name, zipFolder(dir), Number(days));
  console.log(`kept ${dir} as artifact ${name} (${id})`);
}
