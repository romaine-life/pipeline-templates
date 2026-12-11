import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {capture,hash,suites} from './lib.mjs';
import {appManifests,built,inputs,input,ignoredBy,matches,packageInputs} from './input-patterns.mjs';
import {testToolchains,toolchainsInputs} from './build-inputs.mjs';
import {downloadsFile} from './layout.mjs';
import {embedded,imageInputs,docLinks,packageReferences} from './dependencies.mjs';
import {packagingInputs,packagingMetadata,releaseInputs,releaseOwn,settings} from './release/inputs.mjs';
import {pythonProjects,requiredDocs,serviceSuites,tofuVersion} from './conventions.mjs';
import {smokeReads} from './layout.mjs';

export const canonical=value=>JSON.stringify(value,(_,item)=>item && typeof item==='object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))) : item);
export function tree(ref='HEAD') {
  return capture('git',['ls-tree','-rz','--full-tree',ref]).split('\0').filter(Boolean).map(line=>{
    const split=line.indexOf('\t'),[mode,type,oid]=line.slice(0,split).split(' ');
    return {path:line.slice(split+1),mode,type,oid};
  });
}
// A built check's inputs (input-patterns.mjs built): what its toolchain's build reads, and the
// other toolchain's where its build runs one (build-inputs.mjs testToolchains), and on Windows
// a Rust test reads the release's downloads list (rust/downloads.mjs).
function builtInputs(check,cfg,read,files) {
  const suite=built[check],inputs=toolchainsInputs(testToolchains(suite,cfg),{...(files ? {files} : {}),...(read ? {read} : {})});
  if(suite==='rust' && cfg.release?.dependencies?.length)inputs.found.push(downloadsFile);
  return inputs;
}
// A check's own patterns (input-patterns.mjs input): its inputs[] entry, or for a built check
// those its toolchain's rules give in this repository.
export function ownPatterns(check,cfg,read,files) {
  return built[check] ? builtInputs(check,cfg,read,files).own : inputs[check];
}
// The inputs a check reads that the repository names rather than its patterns (rule 2): the
// same list decides whether the check runs (relevant) and what its fingerprint covers.
export async function found(check,cfg,read,files) {
  if(built[check])return builtInputs(check,cfg,read,files).found;
  if(check==='docs.validate')return [...docLinks().flatMap(target=>[target,`${target.replace(/\/+$/,'')}/**`]),...requiredDocs];
  if(check==='default.rules'){const {dependencies}=await import('./default/rules.mjs');return dependencies();}
  if(check.endsWith('.image'))return [...appManifests,...imageInputs((check==='cluster-service.image'?cfg.cluster:cfg.web) || {},read)];
  // The smoke test runs the PR's build of the repository's own images (cluster-service/smoke.mjs).
  if(check==='cluster-service.smoke')return [...smokeReads(cfg.cluster?.smokeScripts || [],read),...(cfg.cluster?.image && cfg.cluster.build!==false ? imageInputs(cfg.cluster,read) : [])];
  if(check==='release.build')return releaseInputs(cfg,read,files);
  if(check==='release.package')return packagingInputs(cfg,read).patterns;
  return [];
}
// An npm package's tests (web-app.test, its folder the variant): the patterns they read, its own
// folder and those it references, whose documentation doesn't count (packageInputs), and the
// files it names elsewhere, which count wherever they are.
export function packageCheck(dir,files,read) {
  const references=packageReferences(dir,files,read);
  return {own:packageInputs(dir,references),found:references.flatMap(name=>[name,...(path.posix.extname(name)?[]:[`${name}.*`])])};
}
// companions are the pull request's upstream companions its tests build with (companions.mjs),
// [{repo, sha}]: their heads are inputs of go.test, rust.test and release.package (whose
// check-build builds with them, MQ-31; and c.test), so a companion's push never reuses a pass. With none, a fingerprint is what it was before companions existed.
export async function fingerprint(check,variant,cfg,suite,entries=tree(),repository=process.env.GITHUB_REPOSITORY,companions=[],uses=[],ammon=null) {
  if(!inputs[check] || check==='release.build')throw new Error(`not a check: ${check}`);
  if(!/^[0-9a-f]{40,64}$/.test(suite))throw new Error('fingerprints require the exact suites commit');
  let configuration={},metadata=[];
  if(check==='dotnet.test')configuration={sdk:'9.0'};
  // .python-version and .nvmrc are inputs to these checks, so their versions are in the fingerprint.
  if(check==='python.test')configuration={projects:pythonProjects(entries.map(entry=>entry.path))};
  if(check==='web-app.test')configuration={package:variant};
  if(check==='tofu.plan')configuration={version:tofuVersion};
  if(check==='cluster-service.manifests')configuration={renders:cfg.cluster?.renders || []};
  if(check==='cluster-service.smoke')configuration={renders:cfg.cluster?.renders || [],scripts:cfg.cluster?.smokeScripts || [],build:Boolean(cfg.cluster?.image) && cfg.cluster?.build!==false,...(cfg.cluster?.context?{context:cfg.cluster.context}:{})};
  if(check.endsWith('.image')) {
    const section=(check==='cluster-service.image'?cfg.cluster:cfg.web) || {};
    configuration={build:section.build!==false,...(section.context?{context:section.context}:{}),...(section.build===false?{image:section.image}:{})};
  }
  if(check==='release.package') {
    configuration=settings(cfg);
    for(const selector of packagingInputs(cfg).metadata)for(const entry of entries.filter(entry=>matches(entry.path,selector.path)))metadata.push({path:entry.path,kind:selector.kind,value:packagingMetadata(selector.kind,capture('git',['show',entry.oid]))});
  }
  if(companions.length && (check==='go.test' || check==='rust.test' || check==='c.test' || check==='release.package'))configuration={...configuration,companions:companions.map(({repo,sha})=>({repo,sha}))};
  // A C component's uses, resolved (c/uses.mjs): each one's commit or digest, so a pass is never
  // reused once a use moves. With none, a fingerprint is what it was before uses existed.
  if(uses.length && check==='c.test')configuration={...configuration,uses:uses.map(({repo,from,sha,version,digest})=>from==='list'?{repo,version,digest}:from==='outside'?{outside:repo,sha}:{repo,sha})};
  // The Ammon a C build uses (c/ammon.mjs ammonPinned): each OS's release by name and SHA-256, so
  // a pass is never reused once ix/ix's release/ammon.pin moves. Without it, what it was before.
  if(ammon && (check.startsWith('c.') || check==='release.package'))configuration={...configuration,ammon};
  if(variant==='services' || check==='web-app.test' || check.endsWith('.image') || check==='release.package' && cfg.release?.image)configuration={...configuration,services:cfg.service || {}};
  const read=file=>{const entry=entries.find(entry=>entry.path===file);return entry?capture('git',['show',entry.oid],{maxBuffer:1<<30}):null;};
  const paths=entries.map(entry=>entry.path);
  const npm=check==='web-app.test'?packageCheck(variant,paths,read):null;
  const own=npm?.own || ownPatterns(check,cfg,read,paths);
  const patterns=[...new Set(npm?.found || await found(check,cfg,read,paths))].sort();
  // A PR's release build also covers what the merge's release reads (PIPT-70).
  const release=check==='release.package'?{own:releaseOwn(cfg,{files:paths,read}) || inputs['release.build'],found:[...new Set(await found('release.build',cfg,read,paths))].sort()}:undefined;
  const files=entries.filter(entry=>input(entry.path,check,patterns,own) || release && input(entry.path,'release.build',release.found,release.own)).sort((a,b)=>a.path.localeCompare(b.path));
  // The repository's setting topics are its configuration too: a topic change never reuses a pass.
  return hash(canonical({version:1,repository,check,variant,suite,ignored:ignoredBy(check),patterns:[...own,...patterns],release,configuration,topics:cfg.topics || [],metadata,files}));
}
export function checkVariants(suite,cfg) {
  const result=[];
  for(const check of Object.keys(inputs).filter(check=>check.startsWith(suite+'.') && check!=='release.build')) {
    const name=check.split('.')[1];
    if(['typos','machete','audit'].includes(name) && !cfg.rust?.lints?.includes(name) || check==='cluster-service.image' && cfg.cluster?.smoke===false || check==='cluster-service.smoke' && !cfg.cluster?.smokeScripts?.length || check.endsWith('.image') && cfg.release?.image && !(check==='cluster-service.image' && cfg.release?.module) || check==='web-app.image' && !cfg.web?.image || check==='release.package' && !cfg.release?.toolchains?.length && !(cfg.release?.image && !cfg.release?.module) || check==='release.manifest' && !cfg.release?.app)continue;
    let variants=check==='web-app.test'?[...(cfg.web?.packages || ['.'])]:['ubuntu-latest'];
    if(name==='test' && ['go','rust','c','cmake','dotnet','python','android'].includes(suite)) {
      variants=[...(cfg[suite]?.platforms || ['ubuntu-latest'])];
      if(serviceSuites.includes(suite) && Object.keys(cfg.service || {}).length){variants=variants.filter(variant=>variant!=='ubuntu-latest');variants.push('services');}
    }
    if(check==='powershell.parse' && cfg.powershell?.windowsPowerShell)variants.push('windows-legacy');
    for(const variant of variants)result.push({check,variant,key:`${check}/${variant}`});
  }
  return result;
}
export const suiteWorkflow=suite=>YAML.parse(fs.readFileSync(path.join(suites,suite,'ci.yml'),'utf8'));
// A job's name; a matrix job's as Forgejo names each of its jobs, the job's name and then its
// matrix values (an npm package's check-test is `check-test (frontend)`).
export function workflowJobName(workflow,id,matrix) {
  const job=workflow.jobs[id];if(!job)throw new Error(`workflow has no job ${id}`);
  const name=job.name || id;if(name.includes('${{'))throw new Error(`check producer name must be fixed: ${name}`);
  if(Boolean(job.strategy?.matrix)!==Boolean(matrix))throw new Error(`${id}: a matrix job's name needs its matrix values, and only its`);
  return matrix ? `${name} (${Object.values(matrix).join(', ')})` : name;
}
export function nativeJob(check,variant,workflow=suiteWorkflow(check.split('.')[0])) {
  const [suite,name]=check.split('.');
  const platform=name==='test' && ['go','rust','c','cmake','dotnet','python','android'].includes(suite) ? `check-test-${variant==='windows-latest'?'windows':'linux'}` : `check-${name}`;
  const id=check==='release.package'?'check-package':variant==='services'?'check-services':variant==='windows-legacy'?'check-parse-legacy':platform;
  return workflowJobName(workflow,id,check==='web-app.test'?{package:variant}:undefined);
}
// The key a check's pass is recorded under (reuse.mjs).
export function cacheKey(check,variant,digest,prefix='ci-pass-v1') {
  if(!/^[0-9a-f]{64}$/.test(digest))throw new Error('invalid check fingerprint');
  return `${prefix}-${check.replaceAll('.','-')}-${variant}-${digest}`;
}
// The job that runs a check and the commit status it reports as.
export function producer(check,variant) {
  const suite=check.split('.')[0];
  const workflow=suiteWorkflow(suite),job=nativeJob(check,variant,workflow);
  return {workflow:`${suite}/ci.yml`,job,context:`${workflow.name} / ${job} (pull_request)`};
}
// Each check a suite runs, one per variant (checkVariants), with the fingerprint of its inputs
// at the checkout's HEAD, the key a pass of it is recorded under and the job that runs it:
// what a change decides before anything looks for a pass (reuse.mjs plan, decide.mjs).
export async function checkEntries(suite,cfg,{suiteSHA,repository,entries=tree(),companions=[],uses=[],ammon=null}) {
  const checks={};
  for(const check of checkVariants(suite,cfg)) {
    const digest=await fingerprint(check.check,check.variant,cfg,suiteSHA,entries,repository,companions,uses,ammon);
    checks[check.key]={...check,fingerprint:digest,cacheKey:cacheKey(check.check,check.variant,digest),producer:producer(check.check,check.variant)};
  }
  return checks;
}
