import {pathToFileURL} from 'node:url';
import {run} from '../lib.mjs';
import {audiences, jobToken} from '../packages.mjs';

// The audience of nelson's Forgejo integration ci-image-publish (nelsong6/forgejo README,
// Package sign-in): it takes this job's own short-lived token as `docker login`'s password,
// for a suite's publish from main or master, on a push or dispatch, and may write packages.
// No registry credential is stored (BAO-15).
export const imagePublishAudience = 'u:1:cd5766fe-554a-40dc-93a5-d8d6e441c444';

async function login(audience, integration) {
  run('docker', ['login', 'forgejo.romaine.life', '--username', 'nelson', '--password-stdin'],
    {input: await jobToken(audience), stdio: ['pipe', 'inherit', 'inherit']});
  console.log(`signed in to forgejo.romaine.life with this job's own token (${integration})`);
}

export const registryLogin = () => login(imagePublishAudience, 'ci-image-publish');
// Reading only, through integration ci-package-read, which admits any CI job: a job pulls a
// private image with no stored token (SES-470). `node registry.mjs read` from a workflow.
export const registryReadLogin = () => login(audiences.read, 'ci-package-read');

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== 'read') throw new Error('usage: node registry.mjs read');
  await registryReadLogin();
}
