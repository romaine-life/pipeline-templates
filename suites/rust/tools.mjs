// The tools a repository's Linux tests need beyond the runner's image, as its test-tool- topics
// select them (topics.mjs) and conventions.mjs defines them: apt packages, installed through
// Artifact Keeper (actions/home-cache routes the runner's apt sources there), and source
// tools, built once per runner into its tool cache and kept. It returns the environment that
// points the tests at them. Windows runners get none: each tool is a Linux test's.
import path from 'node:path';
import {run} from '../lib.mjs';
import {testToolDefs} from '../conventions.mjs';

const cache = 'https://artifacts.home.romaine.life/general';

// Builds one source tool into DIR unless an earlier job on this runner did: the tarball from
// Artifact Keeper, checked by its sha256, configured, made and installed. Jobs on one runner
// share the tool cache, so one builds while the others wait (as actions/rust-toolchain does).
const build = String.raw`
mkdir -p "$(dirname "$DIR")"
exec 9>"$(dirname "$DIR")/.lock"
flock 9
if [ ! -f "$DIR/.built" ]; then
  rm -rf "$DIR"
  tmp=$(mktemp -d)
  curl -fsSL -o "$tmp/source.tar.gz" "$URL"
  echo "$SHA256  $tmp/source.tar.gz" | sha256sum -c -
  tar -xzf "$tmp/source.tar.gz" -C "$tmp"
  src=$(find "$tmp" -mindepth 1 -maxdepth 1 -type d)
  (cd "$src" && ./configure --prefix="$DIR" && make -j4 && make install)
  rm -rf "$tmp"
  touch "$DIR/.built"
fi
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
  for (const [name, tool] of tools.filter(([, t]) => t.source)) {
    const dir = path.posix.join(process.env.RUNNER_TOOL_CACHE || '/opt/hostedtoolcache', 'test-tools', `${name}-${tool.version}-${tool.sha256.slice(0, 12)}`);
    run_('bash', ['-euo', 'pipefail', '-c', build], {env: {DIR: dir, URL: `${cache}/${tool.source}`, SHA256: tool.sha256, PROGRAM: tool.program}});
    env[tool.env] = path.posix.join(dir, tool.program);
  }
  return env;
}
