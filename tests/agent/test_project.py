"""H01 rejection tests. The miniature project is not GPU runtime evidence."""
import hashlib
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

from tools.agent.core import policy_checks
from tools.agent.orchestrator import Run, seal_attempt
from tools.validation.bound import CHECK, SCENE, SKY, stage_assets, verify_build
from tools.validation.cli import digest, git, run_case, save
from tools.validation.project import project_case


class ProjectTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "repo"
        self.root.mkdir()
        git(self.root, "init", "-q")
        (self.root / "CMakeLists.txt").write_text("""
cmake_minimum_required(VERSION 3.20)
project(GateFixture CXX)
add_executable(Demo main.cpp)
add_executable(Unrelated unrelated.cpp)
add_dependencies(Unrelated Demo)
""")
        (self.root / "main.cpp").write_text("int main() {return 0;}")
        (self.root / "unrelated.cpp").write_text("void missing(); int main() {missing();}")
        git(self.root, "add", ".")
        git(self.root, "-c", "user.name=fixture", "-c", "user.email=test@localhost",
            "commit", "--no-gpg-sign", "-qm", "project")
        self.sha = git(self.root, "rev-parse", "HEAD")
        self.folder = self.base / "build.project"

    def test_mandatory_build(self):
        task = dict(id="A", objective="change", dependencies=[], allowed_paths=["main.cpp"],
                    context=[], required_checks=["source"], max_repairs=1)
        plan = dict(base=self.sha, authorized=False, model="fake", review_model="fake",
                    milestone="test", tasks=[task], milestone_checks=[])
        checks = {"source": {"steps": [["git", "status"]]}}
        with self.assertRaisesRegex(ValueError, "require"):
            Run(self.root, self.base / "state", plan, {"checks": checks}, True)
        checks["build.project"] = {"steps": [["git", "status"]]}
        with self.assertRaisesRegex(ValueError, "built-in"):
            policy_checks({"checks": checks})
        checks["build.project"] = {"project_build": True}
        run = Run(self.root, self.base / "state", plan, {"checks": checks}, True)
        self.addCleanup(run.db.close)
        for stage in (task, None):
            self.assertEqual(run.requirements(stage), ["build.project", "source"])

        checks[CHECK] = {"bound_capture": True}
        run = Run(self.root, self.base / "capture", plan, {"checks": checks}, True)
        self.addCleanup(run.db.close)
        for stage in (task, None):
            with patch("sys.platform", "darwin"):
                self.assertEqual(run.requirements(stage), ["build.project", "source", CHECK])
            with patch("sys.platform", "win32"):
                self.assertEqual(run.requirements(stage), ["build.project", "source"])
        task["required_checks"].append(CHECK)
        with patch("sys.platform", "darwin"):
            self.assertEqual(run.requirements(None), ["build.project", "source", CHECK])
        run.cases["architecture.runtime_boundary"] = checks["source"]
        for stage in (task, None):
            self.assertIn("architecture.runtime_boundary", run.requirements(stage))

    @unittest.skipUnless(shutil.which("cmake") and shutil.which("ninja"), "CMake/Ninja required")
    def test_unrelated_link_failure_blocks_demo(self):
        case = project_case()
        case.pop("dependency_cache", None)
        result = run_case("build.project", case, self.root, self.folder, self.sha)
        self.assertEqual(result["status"], "FAIL")
        self.assertEqual(result["commands"][0]["exit_code"], 0)
        self.assertNotEqual(result["commands"][1]["exit_code"], 0)
        self.assertTrue((self.folder / case["outputs"][-1]).is_file())
        self.assertIn("missing", (self.folder / "1.log").read_text(errors="replace"))

    def fixture(self):
        from tools.validation.project import build_inventory
        build = self.folder / "build"
        (build / "_autogen").mkdir(parents=True)
        (build / "_autogen/MetalBuiltins.metallib").write_bytes(b"builtins")
        (build / "_autogen/extra.metallib").write_bytes(b"shader")
        (build / "Demo").write_bytes(b"candidate")
        (build / "CMakeCache.txt").write_text(
            f"CMAKE_HOME_DIRECTORY:INTERNAL={self.root}\nCMAKE_GENERATOR:INTERNAL=Ninja\n"
            "USE_SLANG:BOOL=ON\nDEMO_ENABLE_METAL4:BOOL=ON\nCMAKE_BUILD_TYPE:STRING=Release\n")
        config, artifacts = build_inventory(self.root, self.folder)
        for name in ("0.log", "1.log"):
            (self.folder / name).write_text("fixture")
        for name in ("build/Demo", "build/CMakeCache.txt", "0.log", "1.log"):
            artifacts[name] = digest(self.folder / name)
        result = dict(sha=self.sha, check="build.project", status="PASS", configuration=config,
                      commands=[dict(exit_code=0, argv=["cmake", "-S", str(self.root), "-B", str(build)]),
                                dict(exit_code=0, argv=["cmake", "--build", str(build), "--target", "all"])],
                      artifacts=artifacts)
        save(self.folder / "result.json", result)
        return digest(self.folder / "result.json")

    def test_mismatched_candidate_or_artifacts(self):
        seal = self.fixture()
        def check():
            return verify_build(self.root, self.folder, self.sha, seal)
        exe = self.folder / "build/Demo"
        self.assertEqual(check(), digest(exe))
        with self.assertRaises(ValueError):
            verify_build(self.root, self.folder, "0" * 40, seal)
        exe.write_bytes(b"stale")
        with self.assertRaisesRegex(ValueError, "stale"):
            check()
        exe.write_bytes(b"candidate")
        (self.folder / "build/_autogen/extra.metallib").unlink()
        with self.assertRaisesRegex(ValueError, "shader"):
            check()
        (self.folder / "result.json").write_text("{}")
        with self.assertRaisesRegex(ValueError, "unsealed"):
            check()

    def test_runtime_must_reference_same_build(self):
        seal = self.fixture()
        save(self.base / "environment.json", {"sha": self.sha})
        out = self.base / CHECK
        out.mkdir()
        result = dict(sha=self.sha, check=CHECK, status="PASS", commands=[dict(exit_code=0)],
                      artifacts={}, build_result_sha256="wrong")
        save(out / "result.json", result)
        with self.assertRaisesRegex(ValueError, "not bound"):
            seal_attempt(self.base, self.sha, self.sha, ["build.project", CHECK], "policy", False)

    def test_pinned_lfs_asset_modified_with_same_size(self):
        source = self.base / "resources"
        source.mkdir()
        git(source, "init", "-q")
        content = b"sample"
        sha = hashlib.sha256(content).hexdigest()
        names = (SCENE, SKY, "GLTF_Sponza/sponza.bin")
        for name in names:
            p = source / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"version https://git-lfs.github.com/spec/v1\noid sha256:{sha}\nsize 6\n")
        git(source, "add", ".")
        git(source, "-c", "user.name=fixture", "-c", "user.email=test@localhost",
            "commit", "--no-gpg-sign", "-qm", "resource pointers")
        revision = git(source, "rev-parse", "HEAD")
        git(self.root, "update-index", "--add", "--cacheinfo", f"160000,{revision},resources")
        git(self.root, "-c", "user.name=fixture", "-c", "user.email=test@localhost",
            "commit", "--no-gpg-sign", "-qm", "pin resources")
        for name in names:
            (source / name).write_bytes(content)
        _, assets = stage_assets(self.root, "HEAD", source, self.base / "good")
        self.assertEqual(assets[SCENE], sha)
        (source / SKY).write_bytes(b"broken")
        with self.assertRaisesRegex(ValueError, "asset hash mismatch"):
            stage_assets(self.root, "HEAD", source, self.base / "bad")
