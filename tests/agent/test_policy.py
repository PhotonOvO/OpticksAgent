"""Process-outside four-domain diff checks (V2 Phase 3)."""
import os
from pathlib import Path
import tempfile
import unittest

from tools.agent import policy
from tools.validation.cli import git


class PolicyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "work"
        self.root.mkdir()
        git(self.root, "init", "-q")
        for rel, text in {
            "render/RenderDevice.cpp": "// source\n",
            "render/Other.cpp": "// other\n",
            "validation/policies/windows.json": "{}\n",
            "AGENTS.md": "# rules\n",
            "tests/agent_cases/test_existing.py": "pass\n",
        }.items():
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        git(self.root, "add", ".")
        git(self.root, "-c", "user.email=t@localhost", "-c", "user.name=t",
            "commit", "--no-gpg-sign", "-qm", "base")
        self.base = git(self.root, "rev-parse", "HEAD")

    def commit(self, edits, remove=(), message="change"):
        for rel, text in edits.items():
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        for rel in remove:
            (self.root / rel).unlink()
        git(self.root, "add", "-A")
        git(self.root, "-c", "user.email=t@localhost", "-c", "user.name=t",
            "commit", "--no-gpg-sign", "-qm", message)
        return git(self.root, "rev-parse", "HEAD")

    def test_exact_contract(self):
        contract = policy.contract_of("engineer", "exact", ["render/RenderDevice.cpp"])
        sha = self.commit({"render/RenderDevice.cpp": "// edited\n"})
        self.assertEqual(policy.verify_diff(self.root, self.base, sha, contract),
                         ["render/RenderDevice.cpp"])
        sha2 = self.commit({"render/Other.cpp": "// outside\n"})
        with self.assertRaisesRegex(ValueError, "outside task contract"):
            policy.verify_diff(self.root, sha, sha2, contract)

    def test_protected_domains_refused(self):
        contract = policy.contract_of("engineer", "exact",
                                      ["validation/policies/windows.json", "AGENTS.md"])
        sha = self.commit({"validation/policies/windows.json": "{\"checks\":{}}\n"})
        with self.assertRaisesRegex(ValueError, "protected domain 1"):
            policy.verify_diff(self.root, self.base, sha, contract)
        sha2 = self.commit({"AGENTS.md": "# loosened rules\n"})
        with self.assertRaisesRegex(ValueError, "protected domain 1"):
            policy.verify_diff(self.root, sha, sha2, contract)

    def test_tests_add_only(self):
        qa = policy.contract_of("qa", "tests-add-only", (), ["tests/agent_cases/test_*.py"])
        (self.root / "tests/agent_cases/test_new.py").write_text("pass\n")
        paths = policy.verify_worktree(self.root, self.base, qa)
        self.assertEqual(paths, ["tests/agent_cases/test_new.py"])
        sha = policy.commit_changes(self.root, ["tests/agent_cases/test_new.py"], "new test")
        policy.verify_diff(self.root, self.base, sha, qa)
        # modifying or deleting an existing test violates add-only
        sha_mod = self.commit({"tests/agent_cases/test_existing.py": "assert True\n"})
        with self.assertRaisesRegex(ValueError, "add-only"):
            policy.verify_diff(self.root, sha, sha_mod, qa)
        sha_del = self.commit({}, remove=["tests/agent_cases/test_existing.py"])
        with self.assertRaisesRegex(ValueError, "add-only"):
            policy.verify_diff(self.root, sha_mod, sha_del, qa)
        # a new file outside the whitelist glob is refused
        (self.root / "tests/agent_cases/other_name.py").write_text("pass\n")
        with self.assertRaisesRegex(ValueError, "whitelisted test path"):
            policy.verify_worktree(self.root, sha_del, qa)

    def test_unsafe_and_no_permission(self):
        for bad in ("../x.txt", "/etc/passwd", ".git/config", "a/./b", "a//b"):
            self.assertIsNotNone(policy.unsafe_path(bad), bad)
        none = policy.contract_of("reviewer", "none")
        sha = self.commit({"render/Other.cpp": "// changed\n"})
        with self.assertRaisesRegex(ValueError, "no write permission"):
            policy.verify_diff(self.root, self.base, sha, none)

    def test_symlink_rejected(self):
        target = self.root / "render/Other.cpp"
        link = self.root / "render/link.cpp"
        try:
            os.symlink(target, link)
        except OSError:
            self.skipTest("symlinks unavailable")
        contract = policy.contract_of("engineer", "exact", ["render/link.cpp"])
        with self.assertRaisesRegex(ValueError, "symlink"):
            policy.verify_worktree(self.root, self.base, contract)

    def test_empty_worktree_change_refused(self):
        contract = policy.contract_of("engineer", "exact", ["render/RenderDevice.cpp"])
        with self.assertRaisesRegex(ValueError, "no changes"):
            policy.verify_worktree(self.root, self.base, contract)


if __name__ == "__main__":
    unittest.main()
