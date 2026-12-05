// The tools a repository's Linux tests need beyond the runner's image, as its test-tool- topics
// select them (topics.mjs) and conventions.mjs defines them: apt packages, installed through
// Artifact Keeper (actions/home-cache routes the runner's apt sources there), and prebuilt
// packages, each downloaded through Artifact Keeper, checked by its sha256 and unpacked into
// the job's own temporary folder. Nothing is built, and nothing outlives the job. It returns
// the environment that points the tests at them. Windows runners get none: each tool is a
// Linux test's.
import path from 'node:path';
import {run} from '../lib.mjs';
import {testToolDefs} from '../conventions.mjs';

const cache = 'https://artifacts.home.romaine.life';

// One prebuilt package into DIR: the .deb from Artifact Keeper, checked by its sha256 and
// unpacked with dpkg-deb, then its program asked its version, so the log says what ran.
const unpack = String.raw`
rm -rf "$DIR"
mkdir -p "$DIR"
curl -fsSL -o "$DIR.deb" "$URL"
echo "$SHA256  $DIR.deb" | sha256sum -c -
dpkg-deb -x "$DIR.deb" "$DIR"
rm -f "$DIR.deb"
"$DIR/$PROGRAM" --version | head -n 1
`;

export function testToolEnvironment(names = [], platform = process.platform, run_ = run) {
  const env = {};
  if (!names.length) return env;
  if (platform !== 'linux') {
    console.log(`test tools ${names.join(', ')}: set up for Linux tests only`);
    return env;
  }
  const tools = names.map(name => {
    const tool = testToolDefs[name];
    if (!tool) throw new Error(`test-tool-${name}: no such tool in conventions.mjs testToolDefs`);
    return [name, tool];
  });
  const apt = tools.flatMap(([, tool]) => tool.apt || []);
  if (apt.length) {
    const asRoot = process.getuid?.() === 0 ? (args => run_('apt-get', args)) : (args => run_('sudo', ['apt-get', ...args]));
    asRoot(['update']);
    asRoot(['install', '-y', '--no-install-recommends', ...apt]);
  }
  for (const [name, tool] of tools.filter(([, t]) => t.deb)) {
    const dir = path.posix.join(process.env.RUNNER_TEMP || '/tmp', 'test-tools', `${name}-${tool.version}`);
    run_('bash', ['-euo', 'pipefail', '-c', unpack], {env: {DIR: dir, URL: `${cache}/${tool.deb}`, SHA256: tool.sha256, PROGRAM: tool.program}});
    env[tool.env] = path.posix.join(dir, tool.program);
  }
  return env;
}
