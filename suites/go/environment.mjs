import fs from 'node:fs';
import {capture} from '../lib.mjs';
// Our Go modules' prefixes. A module is named for where it lives, forgejo.romaine.life/<owner>/
// (AGT-85), its owner romaine-life or the ordos organization (ORD-23), renamed ix (ORD-78, whose
// redirects keep the ordos names fetching); github.com/romaine-life/ is
// the older name, after the GitHub push mirrors, which the modules named before it keep. All come
// from Forgejo.
export const moduleOwners = ['romaine-life', 'ordos', 'ix'];
export const prefixes = [...moduleOwners.map(owner => `forgejo.romaine.life/${owner}/`), 'github.com/romaine-life/'];
export const ours = path => prefixes.some(prefix => path.startsWith(prefix));
// Our Go modules come from Forgejo through git, never through a Go
// proxy: a new tag is on Forgejo the moment it's pushed, while the home proxy (Artifact Keeper,
// whose source is proxy.golang.org reading the GitHub push mirrors) gets it later (PIPT-61).
// For go.mod's text, the variables and git settings that do that, or nothing when it requires
// none of them; with a token, git signs in to Forgejo with it.
export function goPrivate(goMod, token, server = process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life') {
  const requirements = goMod.split(/\r?\n/).filter(line => !line.startsWith('module ')).join('\n');
  if (!prefixes.some(prefix => requirements.includes(prefix))) return null;
  // A github.com name is rewritten to Forgejo; a forgejo.romaine.life one is fetched there as
  // named. The sign-in covers both, being for each owner's folder on Forgejo.
  const base = owner => `${server.replace(/\/$/, '')}/${owner}/`;
  const git = [[`url.${base('romaine-life')}.insteadOf`, 'https://github.com/romaine-life/']];
  if (token) for (const owner of moduleOwners) git.push([`http.${base(owner)}.extraheader`, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);
  const privateModules = prefixes.map(prefix => `${prefix}*`).join(',');
  return {env: {GOPRIVATE: privateModules, GONOSUMDB: privateModules}, git};
}
// The git setting that signs in to every repository on Forgejo with a token: the job's
// read:repository one (ci-repo-read), for an image build's fetch of a private repository
// (cluster-service/image.mjs, forgejo-git).
export function forgejoSignIn(token, server = process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life') {
  return [[`http.${server.replace(/\/$/, '')}/.extraheader`, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]];
}
// The same settings as a git config file, which a Docker build mounts as a secret
// (cluster-service/image.mjs).
export function gitConfigFile(git) {
  const quote = text => text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return git.map(([key, value]) => {
    const section = key.slice(0, key.indexOf('.')), name = key.slice(key.lastIndexOf('.') + 1), sub = key.slice(section.length + 1, key.lastIndexOf('.'));
    return `[${section} "${quote(sub)}"]\n\t${name} = "${quote(value)}"\n`;
  }).join('');
}
// goMod: the go.mod text whose requirements decide it, the checkout's own unless given (a group
// job passes every workspace module's, go/group.mjs).
export function goEnvironment(goMod = fs.readFileSync('go.mod', 'utf8')) {
  const settings = goPrivate(goMod, process.env.PRIVATE_GO_TOKEN);
  if (!settings) return;
  const env = {...settings.env, GIT_CONFIG_COUNT: String(settings.git.length)};
  settings.git.forEach(([key, value], i) => Object.assign(env, {[`GIT_CONFIG_KEY_${i}`]: key, [`GIT_CONFIG_VALUE_${i}`]: value}));
  Object.assign(process.env, env);
}
// An OpenTofu provider's tests drive it through tofu, which TF_ACC turns on: the job puts tofu
// on PATH (pull-request check, the PC's own), and terraform-plugin-testing runs the binary
// TF_ACC_TERRAFORM_PATH names rather than looking for terraform.
export function tofuAcceptance() {
  process.env.TF_ACC = '1';
  if (process.env.TF_ACC_TERRAFORM_PATH) return;
  try { process.env.TF_ACC_TERRAFORM_PATH = capture(process.platform === 'win32' ? 'where.exe' : 'which', ['tofu']).split(/\r?\n/)[0]; }
  catch { throw new Error("an OpenTofu provider's tests need tofu on PATH (install OpenTofu, or name its binary in TF_ACC_TERRAFORM_PATH)"); }
}
