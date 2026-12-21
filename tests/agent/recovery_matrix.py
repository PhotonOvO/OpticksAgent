"""Run the Windows recovery matrix explicitly with temporary local repositories."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from unittest.mock import patch

from test_macro import MacroTest, qa_fix, OK_REVIEW


class PowerLoss(BaseException):
    pass


def scenario(point):
    case = MacroTest()
    case.setUp()
    try:
        doc = case.goals(continuous=True, goal={"checks": ["obs"], "max_repairs": 4})
        first = case.make(doc)
        calls = []
        def model(role, gid, out, invoke, **kwargs):
            if role == "qa":
                return qa_fix()
            if role == "reviewer":
                return OK_REVIEW
            if role != "engineer":
                raise AssertionError(role)
            calls.append(gid)
            return "CANDIDATE", case.fake_implement("fixed")(first.work, out, "", {"id": gid}, "")
        method, when, occurrence = point
        original = getattr(first, method)
        hits = 0
        def interrupt(*args, **kwargs):
            nonlocal hits
            hits += 1
            if hits == occurrence and when == "before":
                raise PowerLoss()
            result = original(*args, **kwargs)
            if hits == occurrence:
                raise PowerLoss()
            return result
        with ExitStack() as stack:
            stack.enter_context(patch.object(first.router, "call", side_effect=model))
            stack.enter_context(patch.object(first, method, side_effect=interrupt))
            with case.assertRaises(PowerLoss):
                first.run()
        second = case.make(doc, create=False)
        with patch.object(second.router, "call", side_effect=model):
            case.assertEqual(second.run(), "CONVERGED", second.ledger)
        case.assertTrue(second.verify())
        case.assertEqual(calls, ["A1"])
        case.assertEqual((case.root / "value.txt").read_text(), "before")
        case.assertEqual(second.ledger["goals"]["A1"]["repair_count"], 1)
        return point
    finally:
        case.doCleanups()


if __name__ == "__main__":
    points = [("checkpoint", "after", 1), ("run_checks", "before", 2),
              ("run_checks", "after", 2), ("review", "before", 1), ("review", "after", 1),
              ("evaluate_acceptance", "before", 2), ("evaluate_acceptance", "after", 2),
              ("advance_integration", "before", 1), ("advance_integration", "after", 1),
              ("finalize", "before", 1)]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(scenario, points * 3))
    print("PASS", len(results), "controller interruption/recovery scenarios")
