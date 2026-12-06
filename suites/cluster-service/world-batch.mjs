// The world batch a member's commit landed in, and the image the batch's run built of it
// (PIPT-110): what a member's release reads to publish that image rather than build it
// (image.mjs). The image job itself is world-image.mjs, which says how the run builds it and why
// the release trusts it.
import {capture, request} from '../lib.mjs';
import {anvilUser, dispatchedRun, logProofs, zipReadable} from '../release/prior-build.mjs';

export const marker = 'CI_WORLD_IMAGE_V1 ';
export const workflow = 'default/group.yml';
export const trailer = 'Anvil-World';
// The run's artifact holding a member's image: Forgejo's artifact names take no slash.
export const artifactName = repo => `world-image-${repo.toLowerCase().replace(/[^\w.-]+/g, '-')}`;

// The batch a commit landed in, from its Anvil-World trailer (`<root>#<batch>`), or null.
export function batchOf(ref = 'HEAD', read = args => capture('git', args)) {
  let value;
  try { value = read(['log', '-1', `--format=%(trailers:key=${trailer},valueonly)`, ref]).trim(); } catch { return null; }
  const match = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(value.split('\n')[0] || '');
  return match ? {root: match[1], batch: Number(match[2])} : null;
}

// The batch run that built this release's image: newest first among the root's runs of the
// group workflow that merge-queue dispatched, the one whose plan job attests this repository at
// this commit and tag in this batch, keeping its image for an hour or more. null (and why) when
// there is none: the release builds.
export async function findWorldImage({source, repository = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA, version = process.env.VERSION,
  token, server = process.env.GITHUB_SERVER_URL, get, now = Date.now(), probe = zipReadable, pages = 5, log = console.log}) {
  if (!source) return null;
  const where = `${source.root}'s world batch ${source.batch}`;
  if (!token) { log(`This commit landed in ${where}, but the job has no read token for its run; building`); return null; }
  const url = `${server}/api/v1/repos/${source.root}`;
  get ??= (address, options = {}) => request(address, {...options, token});
  const covers = proof => proof.batch === source.batch && proof.root === source.root && proof.repo === repository && proof.commit === sha && proof.tag === version;
  for (let page = 1; page <= pages; page++) {
    const listing = await get(`${url}/actions/runs?limit=50&page=${page}`);
    const runs = (listing.workflow_runs || []).filter(run => run.workflow_id === workflow && dispatchedRun(run) && run.trigger_user?.login === anvilUser).sort((a, b) => b.id - a.id);
    for (const run of runs) {
      const plan = (await get(`${url}/actions/runs/${run.id}/jobs`)).find(job => job.name === 'plan');
      if (plan?.status !== 'success') continue;
      const proofs = await logProofs(plan, marker, get, url);
      if (!proofs.some(covers)) continue;
      const artifact = (await get(`${url}/actions/runs/${run.id}/artifacts`)).find(item => item.name === artifactName(repository) && !item.expired && Date.parse(item.expires_at) > now + 3600e3);
      if (!artifact) { log(`${where}'s run ${run.html_url || run.id} attests this image but keeps no ${artifactName(repository)} for an hour more; building`); return null; }
      if (!await probe(`${url}/actions/artifacts/${artifact.id}/zip`, token)) throw new Error(`run ${run.id}'s image can't be downloaded with a read token`);
      log(`${where}'s run ${run.html_url || run.id} built this image at this commit and tag; publishing its image instead of building it`);
      return {run: run.id, artifact, url, token, batch: source.batch, root: source.root};
    }
    if ((listing.workflow_runs || []).length < 50) break;
  }
  log(`No run of ${where} in ${source.root} attests ${repository} at ${sha.slice(0, 12)} and ${version}; building`);
  return null;
}
