"""Baseline controlled acceptance case.

The QA role adds new files under tests/agent_cases/test_*.py; the policy check
test.agent.cases runs this directory with unittest discovery, so no per-test
edit to validation/policies/*.json is ever required. This baseline passes on a
clean repository and proves the controlled entry is wired.
"""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]


class RepoBaseline(unittest.TestCase):
    def test_repo_rules_present(self):
        self.assertTrue((ROOT / "AGENTS.md").is_file())
        self.assertIn("公共 RHI 不变量", (ROOT / "AGENTS.md").read_text(encoding="utf8"))


if __name__ == "__main__":
    unittest.main()
