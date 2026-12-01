import {capture, run} from '../lib.mjs';
import {config} from '../config.mjs';
import {goReleaserBuilds, goReleaserConfig, unreleasedCommands, unstampedBuilds} from './goreleaser.mjs';
import {goEnvironment} from './environment.mjs';
goEnvironment();
const builds = goReleaserBuilds();
// A program added under cmd/ without its build fails the release (build.mjs); checking here
// fails its pull request instead, since a new cmd/ folder doesn't start the release check.
if (builds.length) {
  const missing = unreleasedCommands(builds);
  if (missing.length) throw new Error(`${goReleaserConfig} builds no program from ${missing.join(', ')}: add a build for each`);
  // Whether each build's VERSION stamp lands depends on its code, so every Go change checks it.
  const unstamped = unstampedBuilds(builds);
  if (unstamped.length) throw new Error(`${goReleaserConfig}: a build doesn't carry the release's VERSION:\n${unstamped.join('\n')}`);
}
// A js/wasm release target's code builds only for js/wasm, so it is vetted there as
// well; a module that is only that (fzt-browser) has no native packages to vet or test.
const wasm = builds.some(b => b.targets.some(t => t.goos === 'js'));
const native = capture('go', ['list', './...']) !== '';
if (!native && !wasm) throw new Error('no Go packages build here, and no js/wasm release target names where they do');
// An OpenTofu provider's tests drive it through tofu, which TF_ACC turns on: the job puts tofu
// on PATH (pull-request check, the PC's own), and terraform-plugin-testing runs the binary
// TF_ACC_TERRAFORM_PATH names rather than looking for terraform.
if (config().release?.tofuProvider) {
  process.env.TF_ACC = '1';
  if (!process.env.TF_ACC_TERRAFORM_PATH) {
    try { process.env.TF_ACC_TERRAFORM_PATH = capture(process.platform === 'win32' ? 'where.exe' : 'which', ['tofu']).split(/\r?\n/)[0]; }
    catch { throw new Error("an OpenTofu provider's tests need tofu on PATH (install OpenTofu, or name its binary in TF_ACC_TERRAFORM_PATH)"); }
  }
}
if (native) {
  run('go', ['vet', '-p', '4', './...']);
  run('go', ['test', '-p', '4', './...']);
}
// With the go-race topic every package's tests run again under the race detector. It
// needs cgo, which the Linux runner has, so it runs there.
const race = config().go?.race || [];
if (race.length && process.platform === 'linux') run('go', ['test', '-race', '-p', '4', ...race], {env: {CGO_ENABLED: '1'}});
if (wasm) run('go', ['vet', '-p', '4', './...'], {env: {GOOS: 'js', GOARCH: 'wasm'}});
