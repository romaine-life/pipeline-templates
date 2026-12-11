// The tools a repository's tests need beyond the runner's image, as its test-tool- topics select
// them (topics.mjs) and conventions.mjs defines them. On Linux: apt packages, installed through
// Artifact Keeper (actions/home-cache routes the runner's apt sources there), and prebuilt
// packages, each downloaded through Artifact Keeper, checked by its sha256 and unpacked into
// the job's own temporary folder, and programs as their releases publish them, downloaded and
// checked the same way. On Windows: NuGet packages, the same way, a tool's files
// unpacked into a folder of their own. Nothing is built, and nothing outlives the job. It returns
// the environment that points the tests at them. Each tool is one platform's: Linux's unless its
// definition says windows.
import os from 'node:os';
import path from 'node:path';
import {run} from '../lib.mjs';
import {tar} from '../tools.mjs';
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

// One program into DIR: the file its release publishes, from Artifact Keeper, checked by its
// sha256, made runnable, then asked its version, so the log says what ran.
const fetchProgram = String.raw`
rm -rf "$DIR"
mkdir -p "$DIR"
curl -fsSL -o "$DIR/$NAME" "$URL"
echo "$SHA256  $DIR/$NAME" | sha256sum -c -
chmod 0755 "$DIR/$NAME"
"$DIR/$NAME" --version | head -n 1
`;

// One NuGet package's files into DIR: the package from Artifact Keeper, checked by its sha256,
// each file (FILES: name=member;...) taken out by Windows' own tar (TAR), which reads zip.
const unpackWindows = String.raw`
$ErrorActionPreference = 'Stop'
if (Test-Path $env:DIR) { Remove-Item -Recurse -Force $env:DIR }
New-Item -ItemType Directory -Force $env:DIR | Out-Null
$package = "$env:DIR.nupkg"
curl.exe -fsSL -o $package $env:URL
if ($LASTEXITCODE) { throw "downloading $env:URL failed" }
$sha256 = (Get-FileHash -Algorithm SHA256 $package).Hash.ToLowerInvariant()
if ($sha256 -ne $env:SHA256) { throw "$env:URL is $sha256, not the pinned $env:SHA256" }
$parts = Join-Path $env:DIR 'package'
New-Item -ItemType Directory -Force $parts | Out-Null
foreach ($file in $env:FILES -split ';') {
  $name, $member = $file -split '=', 2
  & $env:TAR -xf $package -C $parts $member
  if ($LASTEXITCODE) { throw "$member is not in $env:URL" }
  Move-Item -Force (Join-Path $parts $member) (Join-Path $env:DIR $name)
}
Remove-Item -Recurse -Force $parts, $package
Get-ChildItem $env:DIR | ForEach-Object { $_.Name }
`;

const known = name => {
  const tool = testToolDefs[name];
  if (!tool) throw new Error(`test-tool-${name}: no such tool in conventions.mjs testToolDefs`);
  return tool;
};

// The tools of names set up on platform: Linux's, or on Windows those whose definition says so.
export function platformTools(names = [], platform = process.platform) {
  return names.filter(name => platform === 'linux' ? !known(name).windows : platform === 'win32' && known(name).windows === true);
}

export function testToolEnvironment(names = [], platform = process.platform, run_ = run) {
  const env = {};
  if (!names.length) return env;
  const here = platformTools(names, platform);
  const elsewhere = names.filter(name => !here.includes(name));
  if (elsewhere.length) console.log(`test tools ${elsewhere.join(', ')}: set up on another platform's tests only`);
  if (platform === 'win32') {
    for (const name of here) {
      const tool = known(name);
      const dir = path.win32.join(process.env.RUNNER_TEMP || os.tmpdir(), 'test-tools', `${name}-${tool.version}`);
      const files = Object.entries(tool.files).map(([file, member]) => `${file}=${member}`).join(';');
      run_('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', unpackWindows], {env: {DIR: dir, URL: `${cache}/${tool.nupkg}`, SHA256: tool.sha256, FILES: files, TAR: tar}});
      env[tool.env] = dir;
    }
    return env;
  }
  if (platform !== 'linux') return env;
  const tools = here.map(name => [name, known(name)]);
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
  for (const [name, tool] of tools.filter(([, t]) => t.bin)) {
    const dir = path.posix.join(process.env.RUNNER_TEMP || '/tmp', 'test-tools', `${name}-${tool.version}`);
    run_('bash', ['-euo', 'pipefail', '-c', fetchProgram], {env: {DIR: dir, NAME: name, URL: `${cache}/${tool.bin}`, SHA256: tool.sha256}});
    env[tool.env] = path.posix.join(dir, name);
  }
  return env;
}
