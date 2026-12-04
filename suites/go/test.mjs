import {capture, run} from '../lib.mjs';
import {config} from '../config.mjs';
import {goReleaserBuilds, goReleaserConfig, unreleasedCommands, unstampedBuilds} from './goreleaser.mjs';
import {goEnvironment, tofuAcceptance} from './environment.mjs';
import {goCompanions} from './companions.mjs';
goEnvironment();
// A pull request's upstream companions (companions.mjs) are built in a go.work with its module,
// where its go.mod requires them; `./...` still names only its own packages.
const work = await goCompanions();
if (work) process.env.GOWORK = work;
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
// An OpenTofu provider's tests run through tofu (environment.mjs, tofuAcceptance).
if (config().release?.tofuProvider) tofuAcceptance();
if (native) {
  run('go', ['vet', '-p', '4', './...']);
  run('go', ['test', '-p', '4', './...']);
}
// With the go-race topic every package's tests run again under the race detector. It
// needs cgo, which the Linux runner has, so it runs there.
const race = config().go?.race || [];
if (race.length && process.platform === 'linux') run('go', ['test', '-race', '-p', '4', ...race], {env: {CGO_ENABLED: '1'}});
if (wasm) run('go', ['vet', '-p', '4', './...'], {env: {GOOS: 'js', GOARCH: 'wasm'}});
