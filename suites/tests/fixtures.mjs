import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {run, suites, templates, kept} from '../lib.mjs';
import {carriedTopics, currentEntry} from './repo-topics.mjs';
const root = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(),'suite-fixtures-'));
const previous = process.cwd();
const write = (file,text) => { fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,text); };
const stage = name=>{fs.mkdirSync(`parts/${name}`,{recursive:true});fs.cpSync('dist',`parts/${name}`,{recursive:true});};
const script = (name,args=[]) => run(process.execPath,[path.join(suites,name),...args]);
try {
  process.chdir(root);
  process.env.DEFAULT_BRANCH='main'; process.env.GITHUB_REF='refs/heads/main'; process.env.GITHUB_EVENT_NAME='push';
  process.env.VERSION='v0.1.1';
  write('.gitignore','dist/\n**/bin/\n**/obj/\n**/__pycache__/\n**/.pytest_cache/\n**/.venv/\n');
  const goTargets=process.platform==='linux' ? 'windows_amd64_v1, linux_arm64_v8.0, darwin_arm64_v8.0' : 'windows_amd64_v1';
  const goReleaser=`version: 2
project_name: fixture
builds:
  - id: fixture
    main: ./cmd/fixture
    binary: "fixture-{{ .Os }}-{{ .Arch }}"
    targets: [${goTargets}]
    no_unique_dist_dir: true
    env: [CGO_ENABLED=0]
    flags: [-p=4, -trimpath]
    ldflags: '-s -w -X main.version={{ .Env.VERSION }}{{ if eq .Os "windows" }} -H windowsgui{{ end }}'
`;
  write('.goreleaser.yaml',goReleaser);
  carriedTopics(({version:1,release:{toolchains:['go','rust','npm','python','dotnet','cmake','powershell']}}));
  write('README.md','# Fixture\n');
  write('go.mod','module example.com/fixture\n\ngo 1.26.2\n');
  write('cmd/fixture/main.go','package main\n\nimport "fmt"\n\nvar version string\n\nfunc main() { fmt.Println(version) }\n');
  write('cmd/fixture/main_test.go','package main\n\nimport "testing"\n\nfunc TestFixture(t *testing.T) { if 2 + 2 != 4 { t.Fatal("arithmetic") } }\n');
  run('gofmt',['-w','cmd/fixture/main.go','cmd/fixture/main_test.go']);
  write('Cargo.toml','[package]\nname="rust-fixture"\nversion="0.1.0"\nedition="2021"\n[lib]\ncrate-type=["cdylib"]\n[[bin]]\nname="rust-fixture-cli"\npath="src/main.rs"\n');
  write('src/lib.rs','#[no_mangle]\npub extern \"C\" fn answer() -> i32 {\n    42\n}\n');
  write('src/main.rs','fn main() {\n    println!("fixture");\n}\n\n#[test]\nfn fixture() {\n    assert_eq!(2 + 2, 4);\n}\n');
  run('cargo',['generate-lockfile']);
  write('frontend/package.json',JSON.stringify({name:'fixture',version:'1.0.0',scripts:{lint:'node -e "process.exit(0)"',test:'node -e "if (2+2!==4) process.exit(1)"',build:'node src/build.mjs'}}));
  write('frontend/package-lock.json',JSON.stringify({name:'fixture',version:'1.0.0',lockfileVersion:3,packages:{'':{name:'fixture',version:'1.0.0'}}}));
  write('frontend/src/build.mjs',"import fs from 'node:fs'; fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/index.html','fixture');");
  write('CMakeLists.txt','cmake_minimum_required(VERSION 3.21)\nproject(fixture C)\ninclude(CTest)\nadd_executable(native_fixture native/fixture.c)\nadd_test(NAME fixture COMMAND native_fixture)\ninstall(TARGETS native_fixture RUNTIME DESTINATION bin)\n');
  write('native/fixture.c','int main(void) { return (2 + 2 != 4); }\n');
  write('CMakePresets.json',JSON.stringify({version:3,configurePresets:[{name:'ci',generator:'Ninja',binaryDir:'${sourceDir}/out',cacheVariables:{CMAKE_BUILD_TYPE:'Release',CMAKE_MSVC_DEBUG_INFORMATION_FORMAT:'Embedded'}}]}));
  run('dotnet',['new','xunit','--no-restore','-n','Fixture','-o','dotnet-fixture']);
  run('dotnet',['new','console','--no-restore','-n','App','-o','dotnet-app']);
  run('dotnet',['new','sln','-n','Fixture']);run('dotnet',['sln','Fixture.sln','add','dotnet-fixture/Fixture.csproj','dotnet-app/App.csproj']);
  run('dotnet',['restore','--use-lock-file','--disable-parallel'],{env:{NUGET_PACKAGES:kept('nuget-packages'),VERSION:'0.1.1'}});
  write('python-fixture/pyproject.toml','[project]\nname="fixture-python"\nversion="0.1.0"\nrequires-python=">=3.12"\n[dependency-groups]\ndev=["ruff==0.14.5", "pytest==8.3.5"]\n[build-system]\nrequires=["hatchling==1.27.0"]\nbuild-backend="hatchling.build"\n');
  write('python-fixture/src/fixture_python/__init__.py','def add(a, b):\n    return a + b\n');
  write('python-fixture/tests/test_fixture.py','from fixture_python import add\n\n\ndef test_add():\n    assert add(2, 2) == 4\n');
  run('uv',['lock','--project','python-fixture'],{env:{UV_CACHE_DIR:kept('uv')}});
  write('tofu/main.tf','output "fixture" {\n  value = "fixture"\n}\n');
  write('commands/fixture.ps1','Write-Output fixture\n');
  write('parse.ps1','param([string]$Name)\nWrite-Output $Name\n');
  run('git',['init','-b','main']);
  run('git',['add','.']);
  run('git',['-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture']);
  process.env.BASE = (await import('../lib.mjs')).capture('git',['rev-parse','HEAD']);
  process.env.RELEASE_TOOLCHAIN='go';
  for (const name of ['go/format.mjs','go/test.mjs','release/build.mjs','rust/format.mjs','rust/test.mjs','rust/build.mjs','web-app/test.mjs','docs/validate.mjs','powershell/files.mjs','powershell/parse.mjs','tofu/plan.mjs','tofu/apply.mjs','cmake/test.mjs','cmake/build.mjs','dotnet/test.mjs','dotnet/build.mjs','python/test.mjs','python/build.mjs','web-app/build.mjs','powershell/build.mjs']) {script(name);if(name==='release/build.mjs')stage('go');}
  const triple=process.platform==='win32'?'x86_64-pc-windows-msvc':'x86_64-unknown-linux-gnu';
  const cfg=currentEntry();cfg.release.rustTargets=[{target:triple}];carriedTopics((cfg));
  process.env.RELEASE_TOOLCHAIN='rust';process.env.RELEASE_PART=`rust-${triple}`;process.env.RELEASE_TARGET=triple;
  script('release/build.mjs');
  if(!fs.existsSync(`dist/${process.platform==='win32'?'rust_fixture-windows-amd64.dll':'librust_fixture-linux-amd64.so'}`))throw new Error('Rust cdylib was not staged');
  stage('rust');
  if(process.platform==='win32') {
    write('cmd/ffi/main.go','package main\n\nimport \"C\"\n\nvar version string\n\n//export Answer\nfunc Answer() C.int { return 42 }\n\n//export Version\nfunc Version() *C.char { return C.CString(version) }\n\nfunc main() {}\n');
    run('gofmt',['-w','cmd/ffi/main.go']);
    write('.goreleaser.yaml',`${goReleaser}  - id: ffi
    main: ./cmd/ffi
    binary: ffi-windows-amd64
    targets: [windows_amd64_v1]
    no_unique_dist_dir: true
    buildmode: c-shared
    env: [CGO_ENABLED=1]
    flags: [-p=4, -trimpath]
    ldflags: '-s -w -X main.version={{ .Env.VERSION }}'
`);
    process.env.RELEASE_TOOLCHAIN='go';process.env.RELEASE_TARGET='windows-amd64-c-shared';process.env.RELEASE_PART='go-windows-amd64-c-shared';
    script('release/build.mjs');if(!fs.existsSync('dist/ffi-windows-amd64.dll'))throw new Error('native Go C-shared DLL was not staged');stage('c-shared');
  }
  delete process.env.RELEASE_TARGET;delete process.env.RELEASE_PART;
  for(const kind of ['cmake','dotnet','python','npm','powershell']){process.env.RELEASE_TOOLCHAIN=kind;script('release/build.mjs');stage(kind);}
  fs.rmSync('dist',{recursive:true,force:true});
  script('release/assemble.mjs');
  // A Godot project whose main and verify scenes use its autoload passes the godot check; a
  // script that doesn't parse, or a verify scene that quits with 1, fails it (godot/check.mjs).
  const scene=(name,file)=>`[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="${file}" id="1"]\n\n[node name="${name}" type="Node"]\nscript = ExtResource("1")\n`;
  write('godot-fixture/project.godot','config_version=5\n\n[application]\n\nconfig/name="Fixture"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.5")\n\n[autoload]\n\nFixture="*res://fixture.gd"\n');
  write('godot-fixture/fixture.gd','extends Node\n\n\nfunc answer() -> int:\n\treturn 42\n');
  write('godot-fixture/main.gd','extends Node\n\n\nfunc _ready() -> void:\n\tprint("fixture %d" % Fixture.answer())\n');
  write('godot-fixture/main.tscn',scene('Main','res://main.gd'));
  write('godot-fixture/verify/verify.gd','extends Node\n\n\nfunc _ready() -> void:\n\tget_tree().quit(0 if Fixture.answer() == 42 else 1)\n');
  write('godot-fixture/verify/verify.tscn',scene('Verify','res://verify/verify.gd'));
  run('git',['add','godot-fixture']);
  script('godot/check.mjs');
  const godotFails=what=>{let passed=false;try{script('godot/check.mjs');passed=true;}catch{}if(passed)throw new Error(`the godot check passed ${what}`);};
  write('godot-fixture/broken.gd','extends Node\n\n\nfunc broken(:\n\tpass\n');
  run('git',['add','godot-fixture']);
  godotFails("a script that doesn't parse");
  run('git',['rm','-qf','godot-fixture/broken.gd']);
  write('godot-fixture/verify/fails.gd','extends Node\n\n\nfunc _ready() -> void:\n\tget_tree().quit(1)\n');
  write('godot-fixture/verify/fails.tscn',scene('Fails','res://verify/fails.gd'));
  run('git',['add','godot-fixture']);
  godotFails('a verify scene that quit with 1');
  run('git',['rm','-qrf','godot-fixture']);
  fs.rmSync('godot-fixture',{recursive:true,force:true});
  // A PlatformIO project builds with the host's compiler (platform native), on Linux, whose runner has one.
  if (process.platform === 'linux') {
    write('platformio-fixture/platformio.ini','[env:native]\nplatform = native@1.2.1\n');
    write('platformio-fixture/src/main.c','int main(void) { return 0; }\n');
    run('git',['add','platformio-fixture']);
    script('platformio/build.mjs');
    run('git',['rm','-qrf','platformio-fixture']);
    fs.rmSync('platformio-fixture',{recursive:true,force:true});
  }
  if (process.platform === 'win32') {
    run('pwsh',['-NoProfile','-NonInteractive','-File',path.join(suites,'powershell/parse.ps1')]);
    run('powershell',['-NoProfile','-NonInteractive','-File',path.join(suites,'powershell/parse.ps1')]);
    run('pwsh',['-NoProfile','-NonInteractive','-File',path.join(suites,'release/sign-windows.ps1')]);
  }
  if (process.platform === 'linux') {
    const pe=fs.readFileSync('dist/fixture-windows-amd64.exe');
    const peOffset=pe.readUInt32LE(0x3c);
    if (pe.readUInt16LE(peOffset+24+68)!==2) throw new Error('Windows GUI subsystem was not linked');
    process.env.GITHUB_EVENT_NAME='pull_request';
    script('release/sign-linux.mjs');
    process.env.GITHUB_EVENT_NAME='push';
    script('rust/lint.mjs',['machete']);
    script('rust/lint.mjs',['typos']);
    script('rust/lint.mjs',['audit']);
    const pod='apiVersion: v1\nkind: Pod\nmetadata:\n  name: fixture\nspec:\n  containers:\n    - name: fixture\n      image: artifacts.home.romaine.life/dockerhub/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f\n';
    write('k8s/pod.yaml',pod);
    write('k8s/kustomization.yaml','resources:\n- pod.yaml\n');
    // The renders follow k8s/: a kustomization, then a chart with a values- case beside it.
    run('git',['add','k8s']);
    carriedTopics(({version:1,suites:['cluster-service']}));
    script('cluster-service/manifests.mjs');
    run('git',['rm','-qf','k8s/kustomization.yaml']);
    write('k8s/Chart.yaml','apiVersion: v2\nname: fixture\nversion: 0.1.0\n');
    write('k8s/templates/pod.yaml',pod);
    write('k8s/values-case.yaml','case: true\n');
    run('git',['add','k8s']);
    script('cluster-service/manifests.mjs');
    if (process.env.CI_FIXTURE_DOCKER === '1') {
      write('Dockerfile','FROM artifacts.home.romaine.life/dockerhub/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f\nENTRYPOINT ["/bin/true"]\n');
      // A repository's other image, in a folder of its own under k8s/image/, is built, self-tested
      // and kept beside its own image (layout.mjs, images).
      write('k8s/image/second/Dockerfile','FROM artifacts.home.romaine.life/dockerhub/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f\nCOPY marker /marker\nENTRYPOINT ["/bin/true"]\n');
      write('k8s/image/second/marker','second\n');
      run('git',['add','k8s/image/second']);
      script('cluster-service/image.mjs',['check']);
      for (const kept of ['.ci-image/image.json','.ci-image/second/image.json']) if (!fs.existsSync(kept)) throw new Error(`the check kept no ${kept}`);
      fs.rmSync('.ci-image',{recursive:true,force:true});
      const cfg=currentEntry();
      cfg.release={toolchains:['go'],image:'cluster'};
      // A cluster image is a cluster service's, selected by its cluster-image topic, and named
      // for the repository.
      carriedTopics((cfg));
      script('release/image.mjs',['check']);
    }
  }
} finally { process.chdir(previous); fs.rmSync(root,{recursive:true,force:true}); }
