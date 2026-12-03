"""python3 -m unittest discover actions/check-fetches/tests"""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import check  # noqa: E402

WORKFLOW = """\
jobs:
  build:
    steps:
      - uses: actions/checkout@v4
      - uses: https://github.com/actions/setup-go@v5
      - uses: https://forgejo.romaine.life/romaine-life/pipeline-templates/actions/x@main
      - run: curl -fsSL https://github.com/yannh/kubeconform/releases/download/v0.8.0/k.tar.gz
      - run: curl -fsSL https://artifacts.home.romaine.life/general/github/yannh/k.tar.gz
      - run: curl -s http://127.0.0.1:8080/health http://artifact-keeper-backend:8080/x "$B/x"
      - run: az login  # internet: deploys to Azure at https://management.azure.com
      # see https://github.com/foo/bar for why
      - run: curl https://${{ env.HOST }}/x https://$host/y
      - run: git config --global url."$ORG".insteadOf "https://github.com/romaine-life/"
      - run: echo '<a xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns="http://example.org/ns">' https://example.org/fetched
"""


class CheckFetches(unittest.TestCase):
    def run_on(self, files):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text, encoding="utf-8")
            out = {p.relative_to(root).as_posix(): list(check.findings(p, p.read_text())) for p in check.files(root)}
            return out, check.main(["check", str(root)])

    def test_names_internet_uses_and_downloads_only(self):
        out, code = self.run_on({".forgejo/workflows/ci.yml": WORKFLOW})
        self.assertEqual([n for n, _ in out[".forgejo/workflows/ci.yml"]], [5, 7, 14])
        self.assertEqual(code, 1)

    def test_clean_repo_passes(self):
        out, code = self.run_on({".forgejo/workflows/ci.yml": "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n"})
        self.assertEqual(code, 0)

    def test_never_reads_github_workflows_even_after_forgejo_cleanup(self):
        bad = "jobs:\n  a:\n    steps:\n      - uses: https://github.com/a/b@v1\n"
        out, _ = self.run_on({".forgejo/workflows/ci.yml": "on: push\n", ".github/workflows/old.yml": bad})
        self.assertNotIn(".github/workflows/old.yml", out)
        out, code = self.run_on({".github/workflows/old.yml": bad})
        self.assertEqual(code, 0)
        self.assertNotIn(".github/workflows/old.yml", out)

    def test_reads_composite_actions(self):
        out, code = self.run_on({"actions/x/action.yml": "runs:\n  steps:\n    - run: wget https://get.helm.sh/helm.tgz\n"})
        self.assertEqual(code, 1)

    def test_names_unpinned_images_in_workflows(self):
        pinned = "artifacts.home.romaine.life/dockerhub/library/alpine:3.22@sha256:" + "a" * 64
        workflow = f"""\
jobs:
  a:
    container:
      image: {pinned}
    services:
      db:
        image: postgres:16
    steps:
      - uses: docker://alpine:3.22
      - run: docker run --rm --network host -v /tmp:/t {pinned} true
      - run: docker run -d --name x -e A=b "$IMAGE"
      - run: docker build -t app:check . && docker run --rm app:check
      - run: docker pull forgejo.romaine.life/nelsong6/app:v1
      - run: |
          docker run --rm \\
            artifacts.home.romaine.life/dockerhub/library/alpine:3.22 true
      - run: docker run --rm alpine:3.22 wget http://1.1.1.1/  # internet: VPN egress probe
"""
        out, code = self.run_on({".forgejo/workflows/ci.yml": workflow})
        self.assertEqual([n for n, _ in out[".forgejo/workflows/ci.yml"]], [7, 9, 15, 17])
        self.assertEqual(code, 1)

    def test_names_unpinned_images_and_fetches_in_dockerfiles(self):
        pinned = "artifacts.home.romaine.life/dockerhub/library/node:20-alpine@sha256:" + "b" * 64
        dockerfile = f"""\
ARG BASE={pinned}
FROM ${{BASE}} AS build
RUN npm ci
FROM build AS test
FROM node:20-alpine
COPY --from=build /app /app
COPY --from=alpine:3.24 /etc/ssl /etc/ssl
# internet: the installer fetches its payload from Microsoft as it runs
ADD https://aka.ms/vs/18/stable/vs_buildtools.exe C:/setup/
RUN curl -fsSL https://go.dev/dl/go.zip -o go.zip
FROM scratch
"""
        out, code = self.run_on({"Dockerfile": dockerfile, "build/Dockerfile.base": "ARG B=alpine:3.24\nFROM $B\n"})
        self.assertEqual([n for n, _ in out["Dockerfile"]], [5, 7, 10])
        self.assertEqual([n for n, _ in out["build/Dockerfile.base"]], [1])
        self.assertEqual(code, 1)

    def test_names_setup_actions_used_where_pipeline_templates_has_one(self):
        workflow = """\
jobs:
  a:
    steps:
      - uses: actions/setup-node@v4
      - uses: actions/setup-go@v5
      - uses: actions/setup-go@v6
      - uses: romaine-life/pipeline-templates/actions/setup-node@main
      - uses: dtolnay/rust-toolchain@stable
      - uses: azure/setup-helm@v5
        with:
          version: v4.3.1
      - uses: azure/setup-helm@v5
        with:
          version: v4.3.1
          downloadBaseURL: https://artifacts.home.romaine.life/general/helm-downloads/
      - run: echo done
"""
        out, code = self.run_on({".forgejo/workflows/ci.yml": workflow})
        self.assertEqual([n for n, _ in out[".forgejo/workflows/ci.yml"]], [4, 5, 6, 8, 9])
        self.assertEqual(code, 1)

    def test_a_wrapper_may_nest_the_action_it_wraps(self):
        for name in ("setup-node", "setup-go"):
            action = f"runs:\n  using: composite\n  steps:\n    - uses: actions/{name}@v6\n"
            out, code = self.run_on({f"actions/{name}/action.yml": action, "actions/other/action.yml": action})
            self.assertEqual(out[f"actions/{name}/action.yml"], [])
            self.assertEqual([n for n, _ in out["actions/other/action.yml"]], [4])

    def test_names_caches_whose_failed_save_passes(self):
        workflow = """\
jobs:
  a:
    steps:
      - uses: actions/cache@v4
      - uses: actions/cache/save@v4
      - uses: actions/cache/restore@v4
      - uses: romaine-life/pipeline-templates/actions/cache-save@main
"""
        out, code = self.run_on({".forgejo/workflows/ci.yml": workflow})
        found = out[".forgejo/workflows/ci.yml"]
        self.assertEqual([n for n, _ in found], [4, 5])
        self.assertIn("cache-save@main", found[0][1])
        self.assertEqual(code, 1)
        action = "runs:\n  using: composite\n  steps:\n    - uses: actions/cache/save@v4\n"
        out, _ = self.run_on({"actions/cache-save/action.yml": action, "actions/other/action.yml": action})
        self.assertEqual(out["actions/cache-save/action.yml"], [])
        self.assertEqual([n for n, _ in out["actions/other/action.yml"]], [4])

    def test_names_tofu_init_in_a_job_without_home_cache(self):
        workflow = """\
jobs:
  cached:
    steps:
      - uses: romaine-life/pipeline-templates/actions/home-cache@main
      - run: tofu -chdir=infra init
  bare:
    steps:
      - name: tofu init needs no comment here
        run: tofu init -backend=false
      - run: tofu fmt -check
      - run: tofu providers lock  # internet: the lock reads the origin registry's signed checksums
  local:
    steps:
      - uses: ./actions/home-cache
      - run: tofu init
"""
        out, code = self.run_on({".forgejo/workflows/ci.yml": workflow})
        self.assertEqual([n for n, _ in out[".forgejo/workflows/ci.yml"]], [9])
        self.assertEqual(code, 1)

    def test_names_cargo_git_dependencies_off_home(self):
        manifest = """\
[dependencies]
a = { git = "https://github.com/x/a", rev = "1" }
b = { git = "https://forgejo.romaine.life/nelsong6/b.git", rev = "2" }
c = "1"
"""
        lock = 'source = "registry+https://github.com/rust-lang/crates.io-index"\nsource = "git+https://github.com/x/a?rev=1#1"\n'
        out, code = self.run_on({"Cargo.toml": manifest, "Cargo.lock": lock})
        self.assertEqual([n for n, _ in out["Cargo.toml"]], [2])
        self.assertEqual([n for n, _ in out["Cargo.lock"]], [2])
        tool = "# check-fetches: not built by home CI (a local tool)\n" + manifest
        out, code = self.run_on({"tools/x/Cargo.toml": tool, "tools/x/Cargo.lock": lock})
        self.assertEqual(code, 0)

    def test_skips_a_dockerfile_home_ci_never_builds(self):
        upstream = "# check-fetches: not built by home CI (upstream's, kept for merges)\nFROM rust\n"
        out, code = self.run_on({"Dockerfile": upstream})
        self.assertEqual(out["Dockerfile"], [])
        self.assertEqual(code, 0)

    def test_skips_go_testdata_fixtures(self):
        fixtures = {"act/runner/testdata/x/action.yml": "runs:\n  using: docker\n  image: docker://alpine\n",
                    "internal/app/testdata/Dockerfile": "FROM alpine\n"}
        out, code = self.run_on(fixtures)
        self.assertEqual(out, {})
        self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
