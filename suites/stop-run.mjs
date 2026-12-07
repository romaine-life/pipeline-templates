// A world batch stops at its first failure (build audit item 4, ORD-46; PIPT-124): a job that has
// failed cancels its own run, so the batch's other jobs end at once instead of building for a batch
// that can't land (ordos run 223: Linux failed at 3:42 PM, and the Windows tests and release build
// ran on for more than ten minutes). anvil reads a cancelled world batch as failed and sends it
// back whole (merge-queue world.go), as it does a failed one. default/group.yml runs this only on
// a failure in a world batch, with a write token (actions/forgejo-token).
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {request} from './lib.mjs';
import {server} from './world.mjs';

export const cancelURL = (env = process.env) => {
  if (!env.GITHUB_REPOSITORY || !env.GITHUB_RUN_ID) throw new Error('stop-run.mjs runs in a job: GITHUB_REPOSITORY and GITHUB_RUN_ID');
  return `${server(env)}/api/v1/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/cancel`;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = cancelURL();
  console.log(`This batch has failed: stopping its other jobs (${url.replace(/\/cancel$/, '')})`);
  await request(url, {method: 'POST'});
}
