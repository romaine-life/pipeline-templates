// A merge publishes the build its pull request already made when nothing that goes into the
// binary changed (PIPT-53): the PR's build stamps the tag the merge would take, and its scope
// attests a fingerprint of everything the build reads, so the merge, once it has reserved
// that same tag, finds the run, checks the fingerprint, and takes its files instead of
// compiling them again. A release-external part does the same (PIPT-55): on the PR, the
// repository's build.yml stamps that tag and hands its files to complete-external.mjs, which
// packages them as a release would and attests the part's fingerprint in that job's log, and
// the workflow keeps them as the run's artifact; the merge, finding them, publishes them
// rather than dispatching build.yml.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {unzipSync} from 'fflate';
import YAML from 'yaml';
import {api,capture,hash,output,request,safePath,templates} from '../lib.mjs';
import {canonical,tree} from '../fingerprints.mjs';
import {input} from '../input-patterns.mjs';
import {releaseInputs,releaseOwn,settings} from './inputs.mjs';
import {localBuilds,releasePlan} from './plan.mjs';
import {waitingFetch} from '../../actions/waiting-fetch.js';

const marker='CI_BUILD_V1 ';
export const artifactName=id=>`check-release-${id}`;
// A prebuild run's files for one app's part (release/group.mjs, MQ-11).
export const prebuiltName=(repo,part)=>`prebuilt-${repo.replace('/','.')}-${part}`;
export const prebuiltMarker='CI_PREBUILT_V1 ';

// The pipeline-templates files a release build runs, so a change anywhere else there doesn't
// build again: the check-build job, every file of the actions it uses, and each script the
// build reaches from release/build.mjs and its toolchains' build.mjs, followed through every
// string in them that names a file here, documents and workflows aside.
export function suiteInputs(kinds,{entries=templateTree(),read=readTemplate}={}) {
  const byPath=new Map(entries.map(entry=>[entry.path,entry.oid]));
  const job=YAML.parse(read(byPath.get('suites/release/ci.yml'))).jobs['check-build'];
  return {job,files:followed(job.steps,['suites/release/build.mjs',...kinds.map(kind=>`suites/${kind==='npm' ? 'web-app' : kind}/build.mjs`)],byPath,read)};
}
// The same for an external part: the files of each action its workflow's steps use from _ci,
// and each script a step runs from _ci/suites, with what those reach. The workflow itself is
// the repository's, so the fingerprint holds it among the repository's files.
export function workflowSuiteInputs(workflow,{entries=templateTree(),read=readTemplate}={}) {
  const byPath=new Map(entries.map(entry=>[entry.path,entry.oid]));
  const steps=Object.values(YAML.parse(workflow)?.jobs || {}).flatMap(job=>job.steps || []);
  const scripts=steps.flatMap(step=>[...String(step.run || '').matchAll(/(?<![\w/.-])(?:\.\/)?_ci\/(suites\/[\w./-]+\.mjs)/g)].map(match=>match[1]));
  return {files:followed(steps,scripts,byPath,read)};
}
// skip: scripts that only carry a build's output, which the build doesn't run.
export function followed(steps,scripts,byPath,read,skip=[]) {
  const files=new Set(['suites/package-lock.json','actions/pins.txt','actions/package.json'].filter(file=>byPath.has(file)));
  const tested=file=>/(^|\/)tests?\//.test(file);
  for(const step of steps) {
    const action=step.uses?.match(/^\.\/_ci\/(actions\/[\w-]+)$/)?.[1];
    if(action)for(const file of byPath.keys())if(file.startsWith(action+'/') && !tested(file))files.add(file);
  }
  const pending=[...scripts];
  while(pending.length) {
    const file=pending.pop();
    if(!byPath.has(file) || files.has(file) || skip.includes(file))continue;
    files.add(file);
    for(const [,,literal] of read(byPath.get(file)).matchAll(/(['"`])([^'"`$\n]+)\1/g)) {
      const candidates=literal.startsWith('.') ? [path.posix.join(path.posix.dirname(file),literal)] : [`suites/${literal}`,literal];
      for(const candidate of candidates.filter(candidate=>byPath.has(candidate) && !/\.(md|ya?ml)$/.test(candidate) && !tested(candidate))) {
        if(/\.m?js$/.test(candidate))pending.push(candidate);else files.add(candidate);
      }
    }
  }
  return [...files].sort().map(file=>({path:file,oid:byPath.get(file)}));
}
// The pipeline-templates files these scripts are, each with its git blob ID: HEAD's tree in a
// checkout of this repository, as a suite run has; in a released package (decide.mjs in anvil,
// MQ-12), which has no checkout, its files as git hashes them, so a fingerprint names the same
// files either way. What the package leaves out (tests) no build reads.
const published=()=>{const file=path.join(templates,'package.json');return fs.existsSync(file) && JSON.parse(fs.readFileSync(file,'utf8')).gitHead!==undefined;};
const packaged=new Map();
export const blobID=bytes=>crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
export function templateTree() {
  if(!published())return capture('git',['-C',templates,'ls-tree','-r','--full-tree','HEAD']).split('\n').filter(Boolean).map(line=>{
    const [meta,file]=line.split('\t');return {path:file,oid:meta.split(' ')[2]};
  });
  return packageTree(templates);
}
export function packageTree(root) {
  const entries=[];
  const walk=dir=>{
    for(const entry of fs.readdirSync(path.join(root,dir),{withFileTypes:true})) {
      const file=dir ? `${dir}/${entry.name}` : entry.name;
      if(entry.isDirectory()){if(!['node_modules','.git'].includes(entry.name))walk(file);continue;}
      if(!entry.isFile())continue;
      const oid=blobID(fs.readFileSync(path.join(root,file)));
      packaged.set(oid,path.join(root,file));entries.push({path:file,oid});
    }
  };
  walk('');
  return entries.sort((a,b)=>a.path<b.path ? -1 : a.path>b.path ? 1 : 0);
}
export const readTemplate=oid=>packaged.has(oid) ? fs.readFileSync(packaged.get(oid),'utf8') : capture('git',['-C',templates,'cat-file','blob',oid]);

// What a release build reads: the files a merge's release reads (release.build, tests and
// documentation aside), the version it stamps, the suite files that build it, the repository's
// settings and the parts it builds. BUILD_TIME is left out: the release says when it was built.
// companions are the pull request's upstream companions its check-build builds with
// (companions.mjs, MQ-31): their heads are inputs too, so a merge, which builds with none, never
// publishes a build holding a companion's unlanded code. With none, the inputs are what they were.
export function buildInputs({cfg,version,entries=tree(),plan=releasePlan(cfg),suite=suiteInputs([...new Set(plan.matrix.include.map(part=>part.toolchain))]),repository=process.env.GITHUB_REPOSITORY,companions=[]}) {
  if(!/^[\w.+-]+$/.test(version || ''))throw new Error('a build fingerprint needs the version it stamps');
  const read=file=>{const entry=entries.find(entry=>entry.path===file);return entry?capture('git',['show',entry.oid]):null;};
  const paths=entries.map(entry=>entry.path),patterns=[...new Set(releaseInputs(cfg,read,paths))].sort(),own=releaseOwn(cfg,{files:paths,read});
  const files=entries.filter(entry=>input(entry.path,'release.build',patterns,own)).sort((a,b)=>a.path.localeCompare(b.path));
  return {version:2,repository,suite,stamp:version,topics:cfg.topics || [],settings:settings(cfg),parts:plan.matrix.include,patterns,files,
    ...(companions.length ? {companions:companions.map(({repo,sha})=>({repo,sha}))} : {})};
}
export const buildFingerprint=options=>hash(canonical(buildInputs(options)));
// Each input's own digest (its first 12 hex digits), printed beside a fingerprint: two builds
// whose fingerprints differ compare these to name what differs (PIPT-104).
export const inputDigests=inputs=>Object.fromEntries(Object.keys(inputs).sort().map(key=>[key,hash(canonical(inputs[key] ?? null)).slice(0,12)]));
export const differing=(a,b)=>[...new Set([...Object.keys(a || {}),...Object.keys(b || {})])].sort().filter(key=>a?.[key]!==b?.[key]);
// An external part's: the same files, stamp and settings, with the part itself as the build's
// one part and the suite files its workflow runs in place of check-build's.
export function externalFingerprint({cfg,part,version,entries=tree(),repository=process.env.GITHUB_REPOSITORY,suite}) {
  if(!suite) {
    const workflow=entries.find(entry=>entry.path===`.forgejo/workflows/${part.workflow}`);
    if(!workflow)throw new Error(`release part ${part.id} has no .forgejo/workflows/${part.workflow}`);
    suite=workflowSuiteInputs(capture('git',['show',workflow.oid]));
  }
  return buildFingerprint({cfg,version,entries,repository,suite,plan:{matrix:{include:[{id:part.id,toolchain:'external',workflow:part.workflow}]}}});
}

// The PR's scope job writes the fingerprint to its own log, which the PR's code can't reach.
// An external part's build writes its own (complete-external.mjs): its workflow is the
// repository's either way, the same file the merge would dispatch.
export function attest(fingerprint,head=capture('git',['rev-parse','HEAD'])) {
  console.log(marker+JSON.stringify({head,fingerprint}));
}
export async function attested(run,job,fingerprint,get,url,mark=marker) {
  return Boolean(await logProof(job,mark,get,url,proof=>proof.head===run.commit_sha && proof.fingerprint===fingerprint));
}
// The first line of a job's log, at any of its attempts, marked mark whose JSON accept takes
// (that JSON), else null.
export async function logProof(job,mark,get,url,accept) {
  for(let attempt=job.attempt || 1;attempt>=1;attempt--) {
    const proof=(await attemptProofs(job,attempt,mark,get,url)).find(accept);
    if(proof)return proof;
  }
  return null;
}
// Every line of a job's log, at every attempt, marked mark, as its JSON.
export async function logProofs(job,mark,get,url) {
  const proofs=[];
  for(let attempt=job.attempt || 1;attempt>=1;attempt--)proofs.push(...await attemptProofs(job,attempt,mark,get,url));
  return proofs;
}
async function attemptProofs(job,attempt,mark,get,url) {
  const log=await get(`${url}/actions/jobs/${job.id}/logs?attempt=${attempt}&q=${encodeURIComponent(mark)}&format=ndjson`,{text:true,allow404:true});
  const proofs=[];
  for(const line of (log || '').split('\n').filter(Boolean)) {
    const content=JSON.parse(line).content || '';
    if(!content.startsWith(mark))continue;
    try {proofs.push(JSON.parse(content.slice(mark.length)));} catch {}
  }
  return proofs;
}

// merge-queue's attestation of a run it started (MQ-12): a commit status on the run's head,
// `anvil / release build` (or `anvil / image build`), success, whose description is the marker
// and {fingerprint, version, run}; an image's may list every image the run builds as
// fingerprints. Only merge-queue's own statuses count: anyone who can write a status could write
// one, while the scope log the PR's code can't reach is the other proof (attested).
export const statusContexts={[marker]:'anvil / release build','CI_IMAGE_V1 ':'anvil / image build'};
export async function statusAttested(run,fingerprint,get,url,mark=marker) {
  const context=statusContexts[mark],seen=new Set();
  for(let page=1;;page++) {
    const statuses=await get(`${url}/statuses/${run.commit_sha}?limit=100&page=${page}`);
    for(const status of statuses) {
      if(status.context!==context || status.status!=='success' || !isAnvilUser(status.creator?.login) || !String(status.description || '').startsWith(mark))continue;
      let proof;
      try {proof=JSON.parse(status.description.slice(mark.length));} catch {continue;}
      if(proof.run===run.id && (proof.fingerprint===fingerprint || Array.isArray(proof.fingerprints) && proof.fingerprints.includes(fingerprint)))return true;
    }
    const fresh=statuses.filter(status=>!seen.has(status.id));
    for(const status of fresh)seen.add(status.id);
    if(statuses.length<100 || !fresh.length)return false;
  }
}
// A run's proof of a fingerprint: its scope's log, or merge-queue's status for a run it started,
// which has no scope job.
export async function proven(run,scope,fingerprint,get,url,mark=marker) {
  return Boolean(scope && await attested(run,scope,fingerprint,get,url,mark)) || await statusAttested(run,fingerprint,get,url,mark);
}

// The merged PR's runs of a workflow, at any of its commits, newest first.
export async function pullRuns(sha,workflow,get,url,log) {
  const pull=await get(`${url}/commits/${sha}/pull`,{allow404:true});
  if(!pull?.number || !pull.merged){log(`${sha} merged no pull request; building`);return null;}
  const heads=[];
  for(let page=1;;page++) {
    const batch=await get(`${url}/pulls/${pull.number}/commits?limit=50&page=${page}&stat=false&verification=false&files=false`);
    heads.push(...batch.map(commit=>commit.sha));
    if(batch.length<50)break;
  }
  const runs=[];
  for(const head of heads) {
    // Not ?event=pull_request: Forgejo's filter leaves out the runs a push to the PR starts.
    const listing=await get(`${url}/actions/runs?head_sha=${head}&limit=50`);
    runs.push(...(listing.workflow_runs || []).filter(run=>run.event==='pull_request' && run.workflow_id===workflow && run.commit_sha===head));
  }
  return {pull,runs:runs.sort((a,b)=>b.id-a.id)};
}
const keptFor=(artifacts,id,now)=>artifacts.find(artifact=>artifact.name===artifactName(id) && !artifact.expired && Date.parse(artifact.expires_at)>now+3600e3);

// The newest run of the merged PR's release suite, at any of its commits, whose scope (or, for a
// run merge-queue started, its status) attested this fingerprint, whose
// every build part succeeded, and whose files are all still kept for an hour or more.
export async function findPrior({sha=process.env.GITHUB_SHA,fingerprint,parts,get=request,url=api(),now=Date.now(),probe=zipReadable,log=console.log}) {
  const found=await pullRuns(sha,'release/ci.yml',get,url,log);
  if(!found)return null;
  const {pull,runs}=found;
  for(const run of runs) {
    const jobs=await get(`${url}/actions/runs/${run.id}/jobs`),scope=jobs.find(job=>job.name==='scope');
    const builds=jobs.filter(job=>job.name.startsWith('check-build ('));
    if(builds.length!==parts.length || builds.some(job=>job.status!=='success'))continue;
    const artifacts=await get(`${url}/actions/runs/${run.id}/artifacts`);
    const kept=parts.map(id=>keptFor(artifacts,id,now));
    if(kept.some(artifact=>!artifact))continue;
    if(!await proven(run,scope,fingerprint,get,url))continue;
    // The finalize job downloads with the same kind of token: proven here, while building is still the fallback.
    if(!await probe(`${url}/actions/artifacts/${kept[0].id}/zip`))throw new Error(`run ${run.id}'s files can't be downloaded with the job's token`);
    log(`Pull request #${pull.number}'s run ${run.html_url || run.id} built these exact inputs as this release; publishing its files`);
    return {run:run.id,artifacts:kept};
  }
  log(`No run of pull request #${pull.number} built these exact inputs as this release; building`);
  return null;
}
// The newest run of the merged PR's external workflow (the part's build.yml) in which a job
// that succeeded attested this part's fingerprint, and whose packaged files are still kept
// for an hour or more.
export async function findPriorExternal({sha=process.env.GITHUB_SHA,fingerprint,part,get=request,url=api(),now=Date.now(),probe=zipReadable,log=console.log}) {
  const found=await pullRuns(sha,part.workflow,get,url,log);
  if(!found)return null;
  const {pull,runs}=found;
  for(const run of runs) {
    const artifact=keptFor(await get(`${url}/actions/runs/${run.id}/artifacts`),part.id,now);
    if(!artifact)continue;
    let proven=false;
    for(const job of (await get(`${url}/actions/runs/${run.id}/jobs`)).filter(job=>job.status==='success'))if(await attested(run,job,fingerprint,get,url)){proven=true;break;}
    if(!proven)continue;
    if(!await probe(`${url}/actions/artifacts/${artifact.id}/zip`))throw new Error(`run ${run.id}'s files can't be downloaded with the job's token`);
    log(`Pull request #${pull.number}'s ${part.workflow} run ${run.html_url || run.id} built release part ${part.id} from these exact inputs as this release; publishing its files instead of dispatching ${part.workflow}`);
    return {run:run.id,artifact};
  }
  log(`No ${part.workflow} run of pull request #${pull.number} built release part ${part.id} from these exact inputs as this release; dispatching it`);
  return null;
}
export async function zipReadable(address,token=process.env.TOKEN) {
  const response=await waitingFetch(address,{headers:{Authorization:`token ${token}`,Range:'bytes=0-0'},timeout: 30000});
  await response.body?.cancel();
  return response.ok;
}

// Each part's files go to parts/release-<id>/, where assemble.mjs reads a build's artifacts.
// A prebuild run's (findAnvil) is another repository's: url is its API, name its artifacts'
// names, and token a read token.
export async function download(run,parts,{get=request,url=api(),directory='parts',name=artifactName,token=process.env.TOKEN}={}) {
  const artifacts=await get(`${url}/actions/runs/${run}/artifacts`);
  for(const id of parts) {
    const artifact=artifacts.find(artifact=>artifact.name===name(id) && !artifact.expired);
    if(!artifact)throw new Error(`run ${run} no longer holds ${name(id)}`);
    const response=await waitingFetch(`${url}/actions/artifacts/${artifact.id}/zip`,{headers:{Authorization:`token ${token}`},timeout: 300000});
    if(!response.ok)throw new Error(`${name(id)}: HTTP ${response.status}`);
    const target=path.join(directory,`release-${id}`);
    fs.mkdirSync(target,{recursive:true});
    for(const [name,bytes] of Object.entries(unzipSync(new Uint8Array(await response.arrayBuffer())))) {
      if(name.endsWith('/'))continue;
      safePath(name);
      fs.mkdirSync(path.dirname(path.join(target,name)),{recursive:true});
      fs.writeFileSync(path.join(target,name),bytes);
    }
  }
}

// A commit anvil pushed from a landing's plan (MQ-11) names the prebuild run that built it ahead
// in its trailer `Anvil-Prebuilt: <library repository>@<library head>`: the library pull
// request's head that run was dispatched on (release/group.yml). None, or one that isn't that,
// claims nothing.
export const prebuiltTrailer='Anvil-Prebuilt';
export function prebuiltSource(values) {
  const named=String(values || '').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  if(named.length!==1)return null;
  const match=named[0].match(/^([\w.-]+\/[\w.-]+)@([0-9a-f]{40}|[0-9a-f]{64})$/);
  return match ? {repo:match[1],head:match[2]} : null;
}
export function commitTrailer(ref='HEAD') {
  try {return prebuiltSource(capture('git',['log','-1',`--format=%(trailers:key=${prebuiltTrailer},valueonly)`,ref]));}
  catch {return null;}
}
const runnerJob={'ubuntu-latest':'build-linux','windows-latest':'build-windows'};

// anvil (merge-queue), which plans landings and serves each plan to a token that reads the
// library's repository, as its module proxy does (release/group.mjs reads it the same way).
export const anvil='https://anvil.home.romaine.life';
export const anvilUser='merge-queue';
// anvil's Forgejo user under either name while it is renamed from merge-queue (MQ-41).
export const isAnvilUser=login=>login===anvilUser || login==='anvil';
export async function fetchPlan(input,{token,fetch=waitingFetch,base=anvil}={}) {
  if(!token)throw new Error("the plan is read with the job's read token (actions/forgejo-token)");
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(input?.id)))throw new Error(`plan id ${JSON.stringify(input?.id)} isn't a plan anvil names`);
  const response=await fetch(`${base}/prebuild/${encodeURIComponent(input.id)}.json`,{headers:{Authorization:`Basic ${Buffer.from(`x:${token}`).toString('base64')}`},timeout:30000});
  if(!response.ok)throw new Error(`plan ${input.id}: anvil answered HTTP ${response.status}${response.status===404 || response.status===410 ? ' (it no longer holds the plan; anvil dispatches again for a new one)' : ''}`);
  return Buffer.from(await response.arrayBuffer());
}
// A file of the library's own at its head that would run as release/group.yml: a repository
// workflow in any folder Forgejo reads workflows from.
export const shadowingWorkflows=['.forgejo','.gitea','.github'].map(dir=>`${dir}/workflows/release/group.yml`);

// The prebuild run that built this release ahead (release/group.yml in the library's repository,
// at the head the trailer names), newest first: a run anvil dispatched (workflow_dispatch, by
// merge-queue), whose plan job and every build job this release's parts ran on succeeded, which
// keeps each part's files for an hour or more, and whose plan job's log attests this repository,
// this tag and this build's fingerprint (CI_PREBUILT_V1) for exactly these parts. Forgejo lists a
// dispatched run with an empty event (it names no webhook event for a dispatch, modules/webhook
// Event) and the dispatch as its trigger_event, which is what says a run was dispatched (PIPT-104). The plan job
// runs no repository code, and its log is the run's own, as a scope job's is: the library's pull
// request can't write it. The attested plan must be anvil's, for this library and head, with
// this app prebuilt at this tag: the trailer names a landing anvil planned, not any repository.
// A library whose head holds a workflow of its own that would run as release/group.yml proves
// nothing: the run could be that file's. Another repository's runs and files, and the plan, are
// read with a read token (actions/forgejo-token). A miss says, for each run, why it was refused,
// and for an attestation of another fingerprint, which of inputs (inputDigests) differ.
export const dispatchedRun=run=>run.trigger_event==='workflow_dispatch' && ['','workflow_dispatch'].includes(run.event ?? '');
export async function findAnvil({source,fingerprint,inputs,parts,version=process.env.VERSION,repository=process.env.GITHUB_REPOSITORY,server=process.env.GITHUB_SERVER_URL,token,get,readPlan,now=Date.now(),probe=zipReadable,log=console.log}) {
  if(!source)return null;
  const where=`${source.repo}@${source.head.slice(0,12)}`;
  if(!token){log(`This commit names the prebuild at ${where}, but the job has no read token for it; building`);return null;}
  const url=`${server}/api/v1/repos/${source.repo}`;
  get??=(address,options={})=>request(address,{...options,token});
  readPlan??=id=>fetchPlan({id},{token});
  const ids=parts.map(part=>part.id),needed=[...new Set(parts.map(part=>runnerJob[part.runner]))];
  if(needed.some(job=>!job)){log(`A part of this release builds on a runner the prebuild doesn't; building`);return null;}
  const listing=await get(`${url}/actions/runs?head_sha=${source.head}&limit=50`);
  const runs=(listing.workflow_runs || []).filter(run=>run.workflow_id==='release/group.yml' && run.commit_sha===source.head).sort((a,b)=>b.id-a.id);
  if(!runs.length){log(`No prebuild run at ${where}; building`);return null;}
  for(const file of shadowingWorkflows) {
    if(await get(`${url}/contents/${file}?ref=${source.head}`,{allow404:true})){log(`${where} holds ${file}, a workflow of its own that would run as release/group.yml, so no run there proves a prebuild; building`);return null;}
  }
  const plans=new Map();
  // Why the plan an attestation names doesn't stand behind it, or '' when it does.
  const unplanned=async proof=>{
    if(!plans.has(proof.plan))plans.set(proof.plan,(async()=>{
      try {return {plan:JSON.parse(Buffer.from(await readPlan(proof.plan)).toString('utf8'))};}
      catch(error){return {error:error.message};}
    })());
    const {plan,error}=await plans.get(proof.plan);
    if(error)return `plan ${proof.plan} can't be read from anvil (${error})`;
    if(plan?.version!==1 || plan.id!==proof.plan)return `plan ${proof.plan} isn't a version 1 plan of that id`;
    if(plan.repo!==source.repo || plan.head!==source.head || !Array.isArray(plan.members) || !plan.members.some(member=>member?.prebuild===true && member.repo===repository && member.tag===version))return `plan ${proof.plan} doesn't prebuild ${repository} at ${version} for ${where}`;
    return '';
  };
  const sameParts=proof=>Array.isArray(proof.parts) && [...proof.parts].sort().join('\0')===[...ids].sort().join('\0');
  const covers=proof=>proof.repo===repository && proof.tag===version && proof.fingerprint===fingerprint && sameParts(proof) && typeof proof.plan==='string';
  // Why none of a plan job's attestations covers this release.
  const uncovered=proofs=>{
    const mine=proofs.filter(proof=>proof.repo===repository);
    if(!mine.length)return `its plan job attests no build of ${repository}`;
    const proof=mine.find(proof=>proof.tag===version) || mine[0];
    if(proof.tag!==version)return `its plan job attests ${repository} at ${proof.tag}, not ${version}`;
    if(!sameParts(proof))return `its plan job attests the parts ${JSON.stringify(proof.parts)}, not ${JSON.stringify(ids)}`;
    if(typeof proof.plan!=='string')return 'its plan job attests no plan';
    const differ=proof.inputs && inputs ? differing(proof.inputs,inputs) : null;
    return `its plan job attests fingerprint ${proof.fingerprint}, not this release's ${fingerprint}${differ ? `: the inputs that differ are ${differ.join(', ') || 'none of those named'}` : ', and names no inputs to compare'}`;
  };
  const refused=[];
  for(const run of runs) {
    const refuse=why=>refused.push(`run ${run.id}: ${why}`);
    if(!dispatchedRun(run)){refuse(`not a dispatch (event ${JSON.stringify(run.event)}, trigger_event ${JSON.stringify(run.trigger_event)})`);continue;}
    if(!isAnvilUser(run.trigger_user?.login)){refuse(`dispatched by ${run.trigger_user?.login ?? 'nobody'}, not ${anvilUser}`);continue;}
    const jobs=await get(`${url}/actions/runs/${run.id}/jobs`),planJob=jobs.find(job=>job.name==='plan');
    const unfinished=['plan',...needed].filter(name=>jobs.find(job=>job.name===name)?.status!=='success');
    if(unfinished.length){refuse(unfinished.map(name=>`${name} ${jobs.find(job=>job.name===name)?.status ?? 'absent'}`).join(', '));continue;}
    const artifacts=await get(`${url}/actions/runs/${run.id}/artifacts`);
    const kept=ids.map(id=>artifacts.find(artifact=>artifact.name===prebuiltName(repository,id) && !artifact.expired && Date.parse(artifact.expires_at)>now+3600e3));
    if(kept.some(artifact=>!artifact)){refuse(`keeps no ${ids.filter((id,i)=>!kept[i]).map(id=>prebuiltName(repository,id)).join(', ')} for an hour more`);continue;}
    const proofs=await logProofs(planJob,prebuiltMarker,get,url),proof=proofs.find(covers);
    if(!proof){refuse(uncovered(proofs));continue;}
    const why=await unplanned(proof);
    if(why){refuse(why);continue;}
    // The finalize job downloads with the same kind of token: proven here, while building is still the fallback.
    if(!await probe(`${url}/actions/artifacts/${kept[0].id}/zip`,token))throw new Error(`prebuild run ${run.id}'s files can't be downloaded with a read token`);
    log(`Prebuild run ${run.html_url || run.id} at ${where} built these exact inputs as this release; publishing its files`);
    return {run:run.id,repo:source.repo,artifacts:kept};
  }
  log(`No prebuild run at ${where} built these exact inputs as this release; building`);
  for(const line of refused)log(`  ${line}`);
  return null;
}

// ---- a world batch's build of its root's release (release/world-release.mjs, PIPT-114) ----

// A commit a world batch landed names the batch in its trailer `Anvil-World: <root>#<batch>`.
export const worldTrailer='Anvil-World';
export const groupWorkflow='default/group.yml';
// The workflows a world batch runs in its root: a Rust world's group, a C world's batch (c/world.yml,
// ORD-136), which attests its release with the same marker and keeps it under the same names.
export const worldWorkflows=[groupWorkflow,'c/world.yml'];
export const worldReleaseMarker='CI_WORLD_RELEASE_V1 ';
// The group workflow's release job; a matrix job's name is `release (<its values>)`.
export const worldReleaseJob='release';
// The batch a commit landed in, from its Anvil-World trailer, or null.
export function batchOf(ref='HEAD',read=args=>capture('git',args)) {
  let value;
  try {value=read(['log','-1',`--format=%(trailers:key=${worldTrailer},valueonly)`,ref]).trim();} catch {return null;}
  const match=/^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(value.split('\n')[0] || '');
  return match ? {root:match[1],batch:Number(match[2])} : null;
}
// The batch run that built this release: newest first among the root's runs of the group workflow
// that merge-queue dispatched at this commit, the one whose plan job attests this repository at
// this commit and tag in this batch, with this fingerprint and exactly these parts, whose release
// jobs all passed, and which keeps each part's files for an hour or more. null (and why) when
// there is none: the release builds. source is the commit's batch (batchOf).
export async function findWorldRelease({source,fingerprint,parts,repository=process.env.GITHUB_REPOSITORY,sha=process.env.GITHUB_SHA,
  version=process.env.VERSION,token,server=process.env.GITHUB_SERVER_URL,get,now=Date.now(),probe=zipReadable,pages=5,log=console.log}) {
  if(!source)return null;
  const where=`${source.root}'s world batch ${source.batch}`;
  if(!token){log(`This commit landed in ${where}, but the job has no read token for its run; building`);return null;}
  if(source.root!==repository){log(`This commit landed in ${where}, whose run builds ${source.root}'s release, not ${repository}'s; building`);return null;}
  const url=`${server}/api/v1/repos/${source.root}`;
  get??=(address,options={})=>request(address,{...options,token});
  const ids=[...parts].sort();
  const attests=proof=>proof.batch===source.batch && proof.root===source.root && proof.repo===repository && proof.commit===sha && proof.tag===version;
  const refused=[];
  // Forgejo lists the runs at this commit alone: a listing of the root's newest runs missed the
  // batch's run under thousands of push runs (ix/ix's batches 10 and 11 on 2026-12-11, ORD-1105).
  for(let page=1;page<=pages;page++) {
    const listing=await get(`${url}/actions/runs?head_sha=${sha}&limit=50&page=${page}`);
    const runs=(listing.workflow_runs || []).filter(run=>worldWorkflows.includes(run.workflow_id) && dispatchedRun(run) && isAnvilUser(run.trigger_user?.login) && run.commit_sha===sha).sort((a,b)=>b.id-a.id);
    for(const run of runs) {
      const refuse=why=>refused.push(`run ${run.id}: ${why}`);
      const jobs=await get(`${url}/actions/runs/${run.id}/jobs`),plan=jobs.find(job=>job.name==='plan');
      if(plan?.status!=='success'){refuse(`its plan job is ${plan?.status ?? 'absent'}`);continue;}
      const proof=(await logProofs(plan,worldReleaseMarker,get,url)).find(attests);
      if(!proof){refuse(`its plan job attests no release of ${repository} at ${sha.slice(0,12)} and ${version} in batch ${source.batch}`);continue;}
      if(proof.fingerprint!==fingerprint){refuse(`it built fingerprint ${proof.fingerprint}, not this release's ${fingerprint}`);continue;}
      if(!Array.isArray(proof.parts) || [...proof.parts].sort().join('\0')!==ids.join('\0')){refuse(`it built the parts ${JSON.stringify(proof.parts)}, not ${JSON.stringify(ids)}`);continue;}
      const built=jobs.filter(job=>job.name===worldReleaseJob || job.name.startsWith(`${worldReleaseJob} (`));
      if(built.length!==ids.length || built.some(job=>job.status!=='success')){refuse(`its release jobs are ${built.map(job=>`${job.name} ${job.status}`).join(', ') || 'absent'}`);continue;}
      const artifacts=await get(`${url}/actions/runs/${run.id}/artifacts`);
      const keep=ids.map(id=>artifacts.find(artifact=>artifact.name===prebuiltName(repository,id) && !artifact.expired && Date.parse(artifact.expires_at)>now+3600e3));
      if(keep.some(artifact=>!artifact)){refuse(`keeps no ${ids.filter((id,i)=>!keep[i]).map(id=>prebuiltName(repository,id)).join(', ')} for an hour more`);continue;}
      // The finalize job downloads with the same kind of token: proven here, while building is still the fallback.
      if(!await probe(`${url}/actions/artifacts/${keep[0].id}/zip`,token))throw new Error(`run ${run.id}'s files can't be downloaded with a read token`);
      log(`${where}'s run ${run.html_url || run.id} built this release at this commit and tag from these exact inputs; publishing its files`);
      return {run:run.id,repo:source.root,artifacts:keep};
    }
    if((listing.workflow_runs || []).length<50)break;
  }
  log(`No run of ${where} built this release from these exact inputs; building`);
  for(const line of refused)log(`  ${line}`);
  return null;
}

// The merge's reserve job: the runs whose files this release publishes, the local parts'
// (prior-run: the merged PR's run, or, for a commit anvil pushed from a landing's plan, the
// prebuild run in prior-repo) and each external part's (prior-external, {part: run}); a part
// with none builds. A lookup that fails builds, as every release did before.
// A commit a world batch landed (its Anvil-World trailer, world) publishes the root's release that
// the batch's run built (release/world-release.mjs, PIPT-114).
export async function findAll({cfg,plan,version,find=findPrior,findExternal=findPriorExternal,findPrebuilt=findAnvil,findWorld=findWorldRelease,source=null,world=null,token,log=console.log}) {
  let local=null,repo='';const external={};
  // A release whose own part is only its joined image builds nothing here: the image's PR build
  // is found by its own fingerprint (cluster-service/prior-image.mjs).
  if(localBuilds(plan)) {
    let fingerprint,inputs;
    try {
      const read=buildInputs({cfg,version,plan});
      fingerprint=hash(canonical(read));inputs=inputDigests(read);
      log(`This release's build fingerprint is ${fingerprint} (${version}; its inputs' digests ${JSON.stringify(inputs)})`);
      local=await find({fingerprint,parts:plan.matrix.include.map(part=>part.id)});
    }
    catch(error){log(`::warning::Looking for the pull request's build failed, so the release builds: ${error.message}`);}
    if(!local && source && fingerprint) {
      try {local=await findPrebuilt({source,fingerprint,inputs,parts:plan.matrix.include,version,token,log});repo=local?.repo ?? '';}
      catch(error){log(`::warning::Looking for the landing's prebuild failed, so the release builds: ${error.message}`);}
    }
    if(!local && world && fingerprint) {
      try {local=await findWorld({source:world,fingerprint,parts:plan.matrix.include.map(part=>part.id),version,token,log});repo=local?.repo ?? '';}
      catch(error){log(`::warning::Looking for the world batch's build failed, so the release builds: ${error.message}`);}
    }
  }
  for(const part of plan.external) {
    try {const prior=await findExternal({fingerprint:externalFingerprint({cfg,part,version}),part});if(prior)external[part.id]=prior.run;}
    catch(error){log(`::warning::Looking for the pull request's build of ${part.id} failed, so the release dispatches ${part.workflow}: ${error.message}`);}
  }
  return {local:local?.run ?? '',repo,external:Object.keys(external).length ? JSON.stringify(external) : ''};
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {config}=await import('../config.mjs');
  const command=process.argv[2],cfg=config(),plan=releasePlan(cfg),parts=plan.matrix.include.map(part=>part.id);
  if(command==='attest') {
    const {parseCompanions}=await import('../companions.mjs');
    attest(buildFingerprint({cfg,version:process.env.VERSION,plan,companions:parseCompanions()}));
  } else if(command==='find') {
    const prior=await findAll({cfg,plan,version:process.env.VERSION,source:commitTrailer(),world:batchOf(),token:process.env.READ_TOKEN});
    output('prior-run',prior.local);
    output('prior-repo',prior.repo);
    output('prior-external',prior.external);
  } else if(command==='download') {
    if(!/^\d+$/.test(process.env.PRIOR_RUN || ''))throw new Error('download needs PRIOR_RUN');
    const repo=process.env.PRIOR_REPO || '';
    if(!repo)await download(process.env.PRIOR_RUN,parts);
    else {
      // A prebuild run's files, in the library's repository (findAnvil).
      if(!/^[\w.-]+\/[\w.-]+$/.test(repo))throw new Error(`PRIOR_REPO ${repo} isn't owner/name`);
      const token=process.env.READ_TOKEN;
      if(!token)throw new Error("a prebuild run's files are read with a read token (READ_TOKEN, actions/forgejo-token)");
      await download(process.env.PRIOR_RUN,parts,{url:`${process.env.GITHUB_SERVER_URL}/api/v1/repos/${repo}`,get:(address,options={})=>request(address,{...options,token}),name:id=>prebuiltName(process.env.GITHUB_REPOSITORY,id),token});
    }
  } else if(command==='external') {
    // Each reused external part's files go to its PR run's packaged names, then to the draft.
    const {stagePart}=await import('./protocol.mjs');
    const reused=JSON.parse(process.env.PRIOR_EXTERNAL || '{}');
    for(const [id,run] of Object.entries(reused)) {
      if(!plan.external.some(part=>part.id===id) || !Number.isSafeInteger(run))throw new Error(`PRIOR_EXTERNAL names no release part's run: ${id}`);
      await download(run,[id],{directory:'external'});
      const folder=path.join('external',`release-${id}`);
      await stagePart(id,fs.readdirSync(folder).map(file=>path.join(folder,file)),{reused:true});
      console.log(`Release part ${id}: published pull request run ${run}'s files, built by nothing on this merge`);
    }
  } else throw new Error('prior-build.mjs attest|find|download|external');
}
