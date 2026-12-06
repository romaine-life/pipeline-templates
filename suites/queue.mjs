import {api,post,request} from './lib.mjs';

// merge-queue lands a PR that carries the repository's `queue` label: it brings the branch
// up to date with its base, which a branch protection blocking outdated branches needs,
// and merges once CI passes. A repository without the label gets it.
export async function queuePR(number,{token,url=api(),get=request,send=post}={}) {
  if(!token)throw new Error('queueing a PR requires a Forgejo write token from actions/forgejo-token');
  if(!Number.isSafeInteger(number) || number<1)throw new Error('queueing requires the PR number');
  // The label is being renamed `anvil` (MQ-41): a repository's `anvil` label is used where it
  // has one, and anvil takes either.
  let label,old;
  for(let page=1;;page++) {
    const batch=await get(`${url}/labels?limit=50&page=${page}`,{token});
    label=batch.find(l=>l.name==='anvil');
    old??=batch.find(l=>l.name==='queue');
    if(label || batch.length<50)break;
  }
  label??=old;
  label??=await send(`${url}/labels`,{name:'queue',color:'0e8a16',description:'merge-queue lands it once CI passes'},{token});
  await send(`${url}/issues/${number}/labels`,{labels:[label.id]},{token});
}
