import fs from 'node:fs';
import path from 'node:path';
// Our Go modules' prefixes. A module is named for where it lives, forgejo.romaine.life/romaine-life/
// (AGT-85); github.com/romaine-life/ is the older name, after the GitHub push mirrors, which the
// modules named before it keep. Both come from Forgejo.
export const prefixes = ['forgejo.romaine.life/romaine-life/', 'github.com/romaine-life/'];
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
  // named. The sign-in covers both, being for Forgejo's romaine-life/.
  const base = `${server.replace(/\/$/, '')}/romaine-life/`;
  const git = [[`url.${base}.insteadOf`, 'https://github.com/romaine-life/']];
  if (token) git.push([`http.${base}.extraheader`, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);
  const privateModules = prefixes.map(prefix => `${prefix}*`).join(',');
  return {env: {GOPRIVATE: privateModules, GONOSUMDB: privateModules}, git};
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
// The go.mod files read are the root's and those of the folders a release builds in
// (.goreleaser.yaml's dir), each that exists: a fork's upstream/ has no root go.mod beside it.
export function goEnvironment(dirs = ['.']) {
  const mods = [...new Set(['.', ...dirs])].map(dir => path.join(dir, 'go.mod')).filter(file => fs.existsSync(file));
  if (!mods.length) throw new Error(`no go.mod at the root or in ${dirs.join(', ')}`);
  const settings = goPrivate(mods.map(file => fs.readFileSync(file, 'utf8')).join('\n'), process.env.PRIVATE_GO_TOKEN);
  if (!settings) return;
  const env = {...settings.env, GIT_CONFIG_COUNT: String(settings.git.length)};
  settings.git.forEach(([key, value], i) => Object.assign(env, {[`GIT_CONFIG_KEY_${i}`]: key, [`GIT_CONFIG_VALUE_${i}`]: value}));
  Object.assign(process.env, env);
}
