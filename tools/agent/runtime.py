"""Per-role CLI selection, isolated attempts, fallback and accounting."""
import argparse
from contextlib import nullcontext
from dataclasses import dataclass
import json
from pathlib import Path
import time

from tools.agent import cli_adapters, pi


TRANSIENT = {"RATE_LIMIT", "SERVICE_UNAVAILABLE", "TIMEOUT"}
DEFAULT_FALLBACK = {"RATE_LIMIT", "SERVICE_UNAVAILABLE", "QUOTA_EXHAUSTED"}


def route(doc, role):
    config = doc.get("roles", {}).get(role)
    if config:
        return config
    key = "review_model" if role in ("reviewer", "investigator") else "model"
    return dict(runtime="pi", model=doc[key])


def _save(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf8")
    tmp.replace(path)


def _usage(folder):
    session = next(folder.glob("*.session.jsonl"), None)
    if session:
        return pi.session_metrics(session)
    return dict(turns=0, tokens=0, cost_usd=0.0, cost_known=False)


def _finish(path, record, status, code=None):
    usage = _usage(path.parent)
    if code == "CLI_UNAVAILABLE":
        usage["cost_known"] = True  # no process was started
    known = usage["cost_known"]
    debit = usage["cost_usd"] + (0 if known else record["unreported_cost_usd"])
    record.update(usage, status=status, error_code=code, ended_at=time.time(),
                  reported_cost_usd=usage["cost_usd"],
                  budget_debit_usd=round(debit, 6))
    if not known:
        record["cost_usd"] = None
    _save(path, record)


def accounting(state, *, recover=False):
    """Rebuild totals only from controller-owned call records, including failed calls."""
    reported = debit = 0.0
    unknown = 0
    for path in state.glob("*-attempt-*/*-call-*/runtime.json"):
        record = json.loads(path.read_text(encoding="utf8"))
        if record["status"] == "RUNNING":
            if not recover:
                continue
            _finish(path, record, "INTERRUPTED", "INTERRUPTED")
        reported += record["reported_cost_usd"]
        unknown += int(not record["cost_known"])
        debit += record["budget_debit_usd"]
    return dict(accumulated_cost_usd=round(reported, 6), unknown_cost_calls=unknown,
                budget_debit_usd=round(debit, 6))


@dataclass
class Call:
    out: Path
    role: str
    runtime: str
    model: str
    limits: dict
    legacy: bool
    use_tools: bool
    handoff: dict | None

    def ask(self, payload):
        if self.handoff:
            payload = dict(payload, unverified_previous_attempt=self.handoff)
        if self.legacy:
            return pi.ask(self.out, self.model, payload)
        request = dict(payload, role_instructions=pi.role(self.role)["prompt"],
                       response_contract="Use only supplied context. Return the requested JSON "
                                         "object. The controller owns tools, writes and checks.")
        if self.runtime == "pi":
            return pi.ask(self.out, self.model, request, **self.limits)
        return cli_adapters.ask(self.out, self.runtime, self.model, self.role, request,
                                **self.limits)


class Router:
    def __init__(self, doc, state, elapsed, event, paused):
        self.doc = doc
        self.state = state
        self.elapsed = elapsed
        self.event = event
        self.paused = paused

    def _limits(self, config, spent, turns, tools):
        budget = self.doc["budget"]
        remaining = budget["max_seconds"] - self.elapsed()
        total = accounting(self.state)["budget_debit_usd"]
        cost = round(min(budget["max_cost_usd"] - total,
                         config.get("max_cost_usd", budget["max_cost_usd"]) - spent), 6)
        left = config.get("max_turns", 60) - turns
        if remaining <= 0 or left <= 0 or cost <= 0:
            raise pi.BudgetExceeded("time, turn or cost budget exhausted before model call")
        if config.get("unreported_cost_usd", 0) > cost:
            raise pi.BudgetExceeded("remaining budget cannot cover an unpriced call")
        return dict(timeout=min(remaining, config.get("timeout", 3600 if tools else 900)),
                    max_cost_usd=cost, max_turns=left)

    def call(self, role, gid, out, invoke, *, reset=None, tools=False, capture=None):
        """One logical request. Only classified CLI failures may change the target."""
        config = route(self.doc, role)
        targets = [config, *config.get("fallback", [])]
        allowed = config.get("fallback_on", DEFAULT_FALLBACK)
        legacy = role not in self.doc.get("roles", {})
        spent, turns, serial = 0.0, 0, 0
        previous = None
        handoff = None
        for index, target in enumerate(targets):
            label = target["runtime"] + "/" + target["model"]
            for retry in range(3):
                if self.paused():
                    raise PauseRequested()
                if reset:
                    reset()
                limits = self._limits(config, spent, turns, tools)
                serial += 1
                folder = out / f"{role}-call-{serial:02d}"
                folder.mkdir()
                use_tools = tools and config["runtime"] == target["runtime"] == "pi"
                call = Call(folder, role, target["runtime"], target["model"], limits, legacy,
                            use_tools, handoff)
                path = folder / "runtime.json"
                record = dict(role=role, runtime=call.runtime, model=call.model, goal=gid,
                              status="RUNNING", started_at=time.time(), fallback_from=previous,
                              use_tools=use_tools, limits=limits,
                              unreported_cost_usd=config.get("unreported_cost_usd", 0))
                _save(path, record)
                try:
                    context = pi.call_limits(**limits) if call.runtime == "pi" else nullcontext()
                    with context:
                        result = invoke(call)
                except pi.CallFailed as exc:
                    _finish(path, record, "FAILED", exc.code)
                    spent += record["budget_debit_usd"]
                    turns += record["turns"]
                    if call.use_tools and capture:
                        partial = capture()
                        if partial:
                            _save(folder / "handoff.json", partial)
                            handoff = partial
                    if index + 1 < len(targets) and exc.code in allowed:
                        nxt = targets[index + 1]
                        self.event(gid, "FALLBACK", f"{role} {label} -> {nxt['runtime']}/"
                                   f"{nxt['model']} ({exc.code})", folder=str(folder.relative_to(self.state)))
                        previous = label
                        break
                    if exc.code not in TRANSIENT or retry == 2:
                        if reset:
                            reset()
                        raise
                    self.event(gid, "RETRY", f"{role} {label} ({exc.code})")
                    time.sleep(min(2 ** (retry + 1), max(0, self.doc["budget"]["max_seconds"]
                                                        - self.elapsed())))
                except BaseException as exc:
                    _finish(path, record, "FAILED", type(exc).__name__)
                    raise
                else:
                    _finish(path, record, "SUCCEEDED")
                    if (record["budget_debit_usd"] > limits["max_cost_usd"] or
                            record["turns"] > limits["max_turns"]):
                        _finish(path, record, "FAILED", "BudgetExceeded")
                        raise pi.BudgetExceeded(f"{role} exceeded its call budget")
                    return result
        raise RuntimeError("unreachable route")


class PauseRequested(RuntimeError):
    """The owner paused the run before another CLI invocation."""


def main():
    """Show resolved role routes without importing the target project's validation runner."""
    from tools.agent import core
    parser = argparse.ArgumentParser(description="Show CLI routes without executing models")
    parser.add_argument("--goals", required=True, type=Path)
    args = parser.parse_args()
    try:
        doc = json.loads(args.goals.read_text(encoding="utf8"))
        core.validate_goal_config(doc)
        for name in pi.roles():
            if name == "architect" and name not in doc.get("roles", {}):
                continue
            config = route(doc, name)
            labels = []
            for target in [config, *config.get("fallback", [])]:
                runtime = target["runtime"]
                try:
                    exe = pi.cli_command(runtime)[-1]
                except pi.CallFailed:
                    exe = "unavailable"
                mode = "json"
                if name == "engineer" and doc.get("engineer_mode", "tools") == "tools":
                    if runtime == config["runtime"] == "pi":
                        mode = "pi-tools"
                    elif runtime != "pi" and doc.get("native_edits"):
                        mode = "native-copy"
                labels.append(f"{runtime}/{target['model']} ({exe}) [{mode}]")
            print(name + ": " + " -> ".join(labels))
    except (OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
