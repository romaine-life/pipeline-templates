import path from 'node:path';
import fs from 'node:fs';
import {run, suites} from '../lib.mjs';
import {phases} from '../progress.mjs';
import {dependencies} from './dependencies.mjs';
import {packageAssets} from './assets.mjs';
import {forgejoDependencies} from '../packages.mjs';
import {config, currentRepository} from '../config.mjs';
import {packageProviders, providerType, providerVersion} from './tofu-provider.mjs';
const kind=process.env.RELEASE_TOOLCHAIN || process.argv[2];
// `files` is a release that builds nothing: its downloads and static assets are the release (plan.mjs).
if (!['go','rust','npm','python','dotnet','cmake','powershell','android','c','files'].includes(kind)) throw new Error('unknown release toolchain');
fs.rmSync('dist',{recursive:true,force:true});fs.mkdirSync('dist');
// When the build happened (Unix seconds), beside its VERSION, for a program that shows both.
process.env.BUILD_TIME ??= String(Math.floor(Date.now()/1000));
const staticAssets=path.join('release','assets',process.env.RELEASE_PART || kind);
// The build is one workflow step, so its log says each phase as it starts and ends (progress.mjs).
await phases(`release build (${kind})`, [
  {name: 'dependencies', run: () => dependencies(kind)},
  // A release that embeds npm packages from Forgejo (fzt-desktop's frontend takes fzt-browser's)
  // installs its root's packages before it builds; the package's own scripts put them in place.
  ...(kind!=='npm' && kind!=='files' && forgejoDependencies('.').length ? [{name: 'npm packages',
    run: () => run(process.platform==='win32' ? 'npm.cmd' : 'npm',['ci','--prefer-offline','--no-audit','--no-fund'],{shell:process.platform==='win32'})}] : []),
  ...(kind!=='files' ? [{name: `${kind} build`, run: () => run(process.execPath,[path.join(suites,kind==='npm' ? 'web-app' : kind,'build.mjs')])}] : []),
  // Each entry on its own: Node 22 counts dist/ itself as the collision when a folder is copied
  // into it, and a static asset must never replace a built one.
  ...(fs.existsSync(staticAssets) ? [{name: 'static assets', run: () => { for(const entry of fs.readdirSync(staticAssets))fs.cpSync(path.join(staticAssets,entry),path.join('dist',entry),{recursive:true,errorOnExist:true,force:false}); }}] : []),
  {name: 'package assets', run: () => packageAssets({kind})},
  // An OpenTofu provider's programs publish as the packages tofu installs (tofu-provider.mjs).
  // A pull request's check build has no release version: its packages are named 0.0.0, which
  // shows they package and assemble, and are never published.
  ...(config().release?.tofuProvider ? [{name: 'provider packages', run: () => packageProviders({type:providerType(currentRepository()),version:providerVersion(process.env.VERSION || 'v0.0.0')})}] : []),
]);
