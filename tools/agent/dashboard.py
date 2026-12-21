"""Read-only HTML progress panel for an agent state directory (V2 Phase 2).

One file, stdlib only. It never writes to the state, never locks the SQLite
database for writing, and does not require the agent runtime to emit anything
beyond what already exists:

  <state>/state.sqlite + ledger.json      macro-loop goal state
  <state>/*-attempt-*/*-call-*/runtime.json  per-call routing and status
  <state>/**/*.session.jsonl              native or normalized role sessions
  <state>/**/policy-audit.jsonl           opticks_agent_policy write decisions
  <state>/**/<check>/result.json          deterministic gate results

Usage:
  python -B -m tools.agent.dashboard --state <dir> --port 8765
  python -B -m tools.agent.dashboard --state <dir> --once <dir>/dashboard.html

Live mode re-renders the whole page per request and relies on a meta refresh;
the static snapshot is self-contained (inline CSS, no external assets).
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import html
import json
from pathlib import Path
import shutil
import sqlite3
import time

REFRESH_DEFAULT = 2.0
ACTIVE_SECONDS = 90.0


def _load_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf8"))
    except (OSError, ValueError):
        return default


def _session_summary(path):
    """Extract turns, cost, last entries and recent tool calls from one session."""
    role = path.name[:-len(".session.jsonl")]
    turns, tokens, cost = 0, 0, 0.0
    calls, last_text, last_ts = [], "", None
    try:
        lines = path.read_text(encoding="utf8", errors="replace").splitlines()
    except OSError:
        lines = []
    for line in lines:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict):
            continue
        ts = entry.get("timestamp")
        if isinstance(ts, str):
            last_ts = ts
        kind = entry.get("type")
        if kind == "message" and isinstance(entry.get("message"), dict):
            msg = entry["message"]
            if msg.get("role") == "assistant":
                turns += 1
                usage = msg.get("usage") or {}
                tokens += int(usage.get("totalTokens") or
                              (usage.get("input") or 0) + (usage.get("output") or 0))
                field = usage.get("cost")
                if isinstance(field, dict):
                    cost += float(field.get("total") or 0.0)
                elif isinstance(field, (int, float)):
                    cost += float(field)
                content = msg.get("content")
                if isinstance(content, list):
                    for block in content:
                        if not isinstance(block, dict):
                            continue
                        if block.get("type") == "toolCall":
                            args = block.get("arguments") or {}
                            brief = args.get("path") or args.get("command") or args.get("pattern") or ""
                            calls.append(dict(name=str(block.get("name") or "?"),
                                              brief=str(brief)[:120]))
                        elif block.get("type") == "text" and block.get("text"):
                            last_text = str(block["text"])[:400]
        elif kind == "usage":
            usage = entry.get("usage") or {}
            if isinstance(usage, dict):
                tokens += int(usage.get("totalTokens") or
                              (usage.get("input") or 0) + (usage.get("output") or 0))
                field = usage.get("cost")
                if isinstance(field, dict):
                    cost += float(field.get("total") or 0.0)
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    age = max(0.0, time.time() - mtime)
    return dict(role=role, path=path.name, turns=turns, tokens=tokens,
                cost_usd=round(cost, 6), calls=calls[-15:], text=last_text,
                age_seconds=round(age, 1), active=age < ACTIVE_SECONDS,
                updated_at=last_ts)


def _sqlite_state(state):
    db = state / "state.sqlite"
    if not db.is_file():
        return dict(tasks=[], events=[])
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1)
        conn.row_factory = sqlite3.Row
        try:
            tasks = [dict(r) for r in conn.execute(
                "SELECT id,status,sha,attempts,reason FROM tasks ORDER BY rowid")]
        except sqlite3.Error:
            tasks = []
        try:
            events = [dict(r) for r in conn.execute(
                "SELECT seq,at,task,status,sha,reason FROM events ORDER BY seq DESC LIMIT 60")]
        except sqlite3.Error:
            events = []
        conn.close()
        return dict(tasks=tasks, events=events)
    except sqlite3.Error:
        return dict(tasks=[], events=[])


def _gates(state):
    rows = []
    for result_path in sorted(state.rglob("result.json")):
        data = _load_json(result_path)
        if not isinstance(data, dict) or "check" not in data or "status" not in data:
            continue
        data = dict(data, folder=result_path.parent.relative_to(state).as_posix())
        data.pop("commands", None)
        rows.append(data)
    return rows[-80:]


def _policy_audit(state):
    lines = []
    for path in sorted(state.rglob("policy-audit.jsonl")):
        try:
            text = path.read_text(encoding="utf8", errors="replace")
        except OSError:
            continue
        for line in text.splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict):
                row["role"] = row.get("role", "")
                lines.append(row)
    blocked = [r for r in lines if not r.get("allow")]
    return dict(total=len(lines), blocked=len(blocked), recent=lines[-30:],
                blocked_recent=blocked[-15:])


def _sessions(state):
    agents = []
    routed = set()
    # A call can fail before its CLI produces a session. Keep the routing
    # record as the primary source for the role, final status and billing.
    for path in sorted(state.glob("*-attempt-*/*-call-*/runtime.json")):
        info = _load_json(path)
        if not isinstance(info, dict) or not isinstance(info.get("role"), str):
            continue
        routed.add(path.parent)
        session = next(path.parent.glob("*.session.jsonl"), None)
        summary = _session_summary(session) if session else dict(
            path=None, calls=[], text="", age_seconds=None, updated_at=None)
        status = info.get("status") or "UNKNOWN"
        cost_known = info.get("cost_known") is True and info.get("cost_usd") is not None
        summary.update(instance=path.parent.relative_to(state).as_posix(),
                       role=info["role"], runtime=info.get("runtime"), model=info.get("model"),
                       status=status, active=status == "RUNNING", error_code=info.get("error_code"),
                       fallback_from=info.get("fallback_from"), cost_known=cost_known,
                       cost_usd=info["cost_usd"] if cost_known else None)
        for field in ("turns", "tokens"):
            if not summary.get(field) or status != "RUNNING":
                summary[field] = info.get(field, summary.get(field, 0))
        agents.append(summary)
    # Older attempts may have several independent Pi sessions in one folder.
    for path in sorted(state.rglob("*.session.jsonl")):
        if path.parent in routed:
            continue
        try:
            summary = _session_summary(path)
            summary["instance"] = path.parent.relative_to(state).as_posix()
            agents.append(summary)
        except OSError:
            continue
    return agents


def _disk(state):
    try:
        usage = shutil.disk_usage(state)
        total_bytes = sum(p.stat().st_size for p in state.rglob("*") if p.is_file())
        return dict(free_gb=round(usage.free / (1024 ** 3), 2),
                    state_mb=round(total_bytes / (1024 ** 2), 1))
    except OSError:
        return dict(free_gb=None, state_mb=None)


def collect(state):
    """Gather the full read-only snapshot for one state directory."""
    state = Path(state).resolve()
    ledger = _load_json(state / "ledger.json", {}) or {}
    contract = _load_json(state / "contract.json", {}) or {}
    goals_doc = contract.get("goals") or {}
    ledger_goals = ledger.get("goals")
    ledger_goals = ledger_goals if isinstance(ledger_goals, dict) else {}
    sql = _sqlite_state(state)
    goals = []
    for goal in goals_doc.get("goals", []):
        gid = goal.get("id")
        entry = ledger_goals.get(gid)
        entry = entry if isinstance(entry, dict) else {}
        goals.append(dict(id=gid, checkpoint=entry.get("checkpoint"), repair_count=entry.get("repair_count"),
                          title=goal.get("title", ""), spec=goal.get("spec", ""),
                          status=entry.get("status", "PENDING"),
                          reason=entry.get("reason", ""),
                          test_sha=entry.get("test_sha"),
                          revisions=entry.get("revisions", 0),
                          evidence=entry.get("evidence") or {},
                          proposal=entry.get("proposal")))
    if not goals:
        for row in sql["tasks"]:
            if row["id"] == "@milestone":
                continue
            goals.append(dict(id=row["id"], title="", spec="", status=row["status"],
                              reason=row["reason"] or "", evidence={}))
    by_id = {goal["id"]: goal for goal in goals}
    for gid, entry in ledger_goals.items():
        graphics = entry.get("graphics") if isinstance(entry, dict) else None
        if gid == "@milestone" or not isinstance(graphics, dict) or not graphics:
            continue
        goal = by_id.get(gid)
        if goal is None:  # A ledger snapshot can predate the contract or SQL projection.
            goal = dict(id=gid, title="", spec="", status=entry.get("status", "PENDING"),
                        reason=entry.get("reason") or "", evidence={})
            goals.append(goal)
        goal["graphics"] = graphics
    budget = goals_doc.get("budget") or {}
    agents = _sessions(state)
    unknown_cost_calls = sum(a.get("cost_known") is False and not a["active"] for a in agents)
    return dict(
        state=str(state),
        milestone=ledger.get("milestone") or goals_doc.get("milestone") or state.name,
        status=ledger.get("status") or "UNKNOWN",
        integration_head=ledger.get("integration_head"),
        base=ledger.get("base") or contract.get("base"),
        elapsed_seconds=ledger.get("elapsed_seconds"),
        accumulated_cost_usd=ledger.get("accumulated_cost_usd"),
        unknown_cost_calls=max(ledger.get("unknown_cost_calls") or 0, unknown_cost_calls),
        budget=budget,
        goals=goals,
        tasks=sql["tasks"],
        events=sql["events"],
        agents=agents,
        gates=_gates(state),
        policy=_policy_audit(state),
        disk=_disk(state),
        generated_at=time.strftime("%Y-%m-%d %H:%M:%S"),
    )


def _e(value):
    return html.escape("" if value is None else str(value))


CSS = """
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:#0f1419;color:#d8dee9}
header{padding:16px 24px;background:#161b22;border-bottom:1px solid #30363d}
h1{margin:0 0 6px;font-size:20px}h2{margin:24px 24px 8px;font-size:16px;color:#8fb3d9}
main{padding:0 24px 40px}
.badges span{display:inline-block;padding:2px 8px;border-radius:10px;margin-right:8px;font-size:12px;background:#21262d}
table{border-collapse:collapse;width:100%;font-size:13px;margin:0 24px 12px;width:calc(100% - 48px)}
th,td{border-bottom:1px solid #21262d;padding:6px 8px;text-align:left;vertical-align:top}
th{color:#8b949e;font-weight:600}
.st{font-weight:700;padding:1px 6px;border-radius:4px;font-size:11px}
.SATISFIED,.PASS,.CHECKPOINTED,.DONE,.SUCCEEDED{background:#1f6f3f;color:#d4f7df}
.RUNNING,.IN_PROGRESS,.IMPLEMENTING,.VALIDATING,.REVIEWING{background:#1c4f82;color:#d4e7ff}
.PENDING,.READY,.IDLE,.WAITING{background:#3b3f46;color:#c9d1d9}
.DEFERRED_EXTERNAL,.WAITING_OWNER_GATE,.PAUSED,.PAUSED_LOW_DISK,.INTERRUPTED{background:#6b5311;color:#ffe9a8}
.FAILED,.EXHAUSTED,.HALTED,.FAIL,.BLOCKED{background:#7d1f26;color:#ffd7da}
.agents{display:grid;grid-template-columns:repeat(auto-fill,minmax(380px,1fr));gap:12px;padding:0 24px}
.card{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:12px;overflow-wrap:anywhere}
.card h3{margin:0 0 6px;font-size:14px}
.rdc{margin:0 24px 12px;font-size:13px}
.rdc p{margin:8px 0;white-space:pre-wrap}
.rdc table{margin:6px 0 0;width:100%;table-layout:fixed}
.rdc th:first-child{width:19%}.rdc th:nth-child(2){width:23%}
.rdc ul{margin-bottom:8px}
.muted{color:#8b949e;font-size:12px}
ul{margin:6px 0 0 18px;padding:0;font-size:12px}
code{background:#21262d;padding:1px 4px;border-radius:3px;font-size:12px}
"""


def _goal_rows(goals):
    rows = []
    for g in goals:
        evidence = g.get("evidence") or {}
        checks = "; ".join(f"{k}={v.get('status') if isinstance(v, dict) else v}"
                           for k, v in evidence.items()) or "-"
        if g.get("checkpoint"):
            checks += " | candidate " + str(g["checkpoint"].get("candidate", ""))[:12]
            checks += " | implementations " + str(g.get("repair_count"))
        rows.append(
            f"<tr><td><code>{_e(g['id'])}</code></td>"
            f"<td><span class='st {_e(g['status'])}'>{_e(g['status'])}</span></td>"
            f"<td>{_e(g.get('title'))}</td>"
            f"<td>{_e(checks)}</td>"
            f"<td>{_e(g.get('test_sha') or '')} rev={_e(g.get('revisions'))}</td>"
            f"<td>{_e(g.get('reason') or '')}</td></tr>")
    if not rows:
        rows.append("<tr><td colspan='6' class='muted'>no goals recorded</td></tr>")
    return ("<table><tr><th>Goal</th><th>Status</th><th>Title</th>"
            "<th>Evidence</th><th>Test</th><th>Reason</th></tr>" + "".join(rows) + "</table>")


def _short_hash(value):
    digest = str(value or "")
    return f"<code title='{_e(digest)}'>{_e(digest[:12]) or '—'}</code>"


def _graphics_evidence(items):
    """Display ledger references as text. Never read or serve the named artifacts."""
    rows = []
    items = items if isinstance(items, list) else []
    for item in items:
        if not isinstance(item, dict):
            continue
        params = item.get("params")
        params = params if isinstance(params, dict) else {}
        fields = [f"EID {_e(params['eid'])}"] if "eid" in params else []
        fields.extend(f"{_e(k)}={_e(v)}" for k, v in params.items() if k not in ("eid", "op"))
        rows.append(
            f"<tr><td><code>{_e(item.get('id'))}</code> {_e(item.get('op'))}</td>"
            f"<td>{' · '.join(fields) or '—'}</td>"
            f"<td><code>{_e(item.get('file'))}</code> {_short_hash(item.get('sha256'))}</td></tr>")
    if not rows:
        return "<p class='muted'>No replay evidence recorded</p>"
    return ("<table><tr><th>Evidence</th><th>Event / parameters</th>"
            "<th>Artifact in state directory · SHA-256</th></tr>" + "".join(rows) + "</table>")


def _graphics_cards(goals):
    cards = []
    for goal in goals:
        info = goal.get("graphics")
        if not isinstance(info, dict) or not info:
            continue
        status = _e(info.get("status") or "UNKNOWN")
        notes = []
        if info.get("summary"):
            notes.append(f"<p><strong>Investigator assessment</strong> · {_e(info['summary'])}</p>")
        for key, title in (("hypotheses", "Hypotheses"), ("unknowns", "Open questions")):
            values = info.get(key)
            if isinstance(values, list) and values:
                bullets = "".join(f"<li>{_e(v)}</li>" for v in values)
                notes.append(f"<strong>{title}</strong><ul>{bullets}</ul>")
        cards.append(
            f"<article class='card rdc'><h3>{_e(goal['id'])} · {_e(info.get('capture'))} "
            f"<span class='st {status}'>{status}</span></h3>"
            f"<div class='muted'>Capture SHA-256 {_short_hash(info.get('sha256'))} · "
            f"Base {_short_hash(info.get('base'))}</div>"
            f"{''.join(notes)}{_graphics_evidence(info.get('evidence'))}</article>")
    return "<h2>RenderDoc investigations</h2>" + "".join(cards) if cards else ""


def _agent_cards(agents):
    if not agents:
        return "<div class='agents'><div class='card muted'>no agent sessions yet</div></div>"
    cards = []
    for a in sorted(agents, key=lambda x: (x["instance"], x["role"])):
        state_badge = _e(a.get("status") or ("RUNNING" if a["active"] else "IDLE"))
        details = []
        if a.get("runtime"):
            details.append(f"<code>{_e(a['runtime'])}</code> · {_e(a.get('model'))}")
        if a.get("fallback_from"):
            details.append(f"Fallback from {_e(a['fallback_from'])}")
        if a.get("error_code"):
            details.append(f"Error <code>{_e(a['error_code'])}</code>")
        route = "".join(f"<div>{line}</div>" for line in details)
        cost = "$" + _e(a["cost_usd"]) if a["cost_usd"] is not None else "unknown"
        age = f" · updated {_e(a['age_seconds'])}s ago" if a["age_seconds"] is not None else ""
        calls = "".join(f"<li><code>{_e(c['name'])}</code> {_e(c['brief'])}</li>"
                        for c in a["calls"]) or "<li class='muted'>no tool calls</li>"
        cards.append(
            f"<div class='card'><h3>{_e(a['role'])} "
            f"<span class='st {state_badge}'>{state_badge}</span></h3>"
            f"{route}<div class='muted'>{_e(a['instance'])}{age}</div>"
            f"<div class='muted'>turns={_e(a['turns'])} tokens={_e(a['tokens'])} cost={cost}</div>"
            f"<div class='muted'>{_e(a['text'][:240])}</div>"
            f"<ul>{calls}</ul></div>")
    return "<div class='agents'>" + "".join(cards) + "</div>"


def _gate_rows(gates):
    rows = "".join(
        f"<tr><td>{_e(g.get('check'))}</td>"
        f"<td><span class='st {_e(g.get('status'))}'>{_e(g.get('status'))}</span></td>"
        f"<td>{_e(g.get('reason') or '')}</td>"
        f"<td>{_e(g.get('seconds'))}</td><td><code>{_e(g.get('folder'))}</code></td></tr>"
        for g in reversed(gates))
    if not rows:
        rows = "<tr><td colspan='5' class='muted'>no gate results yet</td></tr>"
    return ("<table><tr><th>Check</th><th>Status</th><th>Reason</th><th>Seconds</th>"
            "<th>Folder</th></tr>" + rows + "</table>")


def _event_rows(events):
    rows = "".join(
        f"<tr><td>{_e(e.get('at'))}</td><td>{_e(e.get('task'))}</td>"
        f"<td><span class='st {_e(e.get('status'))}'>{_e(e.get('status'))}</span></td>"
        f"<td>{_e(e.get('reason') or '')[:300]}</td></tr>" for e in events[:30])
    if not rows:
        rows = "<tr><td colspan='4' class='muted'>no events yet</td></tr>"
    return ("<table><tr><th>When</th><th>Task</th><th>Status</th><th>Reason</th></tr>"
            + rows + "</table>")


def _audit_rows(policy):
    rows = "".join(
        f"<tr><td>{_e(r.get('role'))}</td><td><code>{_e(r.get('tool'))}</code></td>"
        f"<td>{_e(r.get('path'))}</td>"
        f"<td><span class='st {'PASS' if r.get('allow') else 'FAIL'}'>"
        f"{'allow' if r.get('allow') else 'block'}</span></td>"
        f"<td>{_e(r.get('reason'))}</td></tr>"
        for r in reversed(policy.get("recent", [])))
    if not rows:
        rows = "<tr><td colspan='5' class='muted'>no policy decisions yet</td></tr>"
    return ("<table><tr><th>Role</th><th>Tool</th><th>Path</th><th>Decision</th>"
            "<th>Reason</th></tr>" + rows + "</table>")


def render_html(data, live=False, interval=REFRESH_DEFAULT):
    goal_counts = {}
    for g in data.get("goals", []):
        goal_counts[g.get("status", "?")] = goal_counts.get(g.get("status", "?"), 0) + 1
    disk = data.get("disk", {})
    refresh = f'<meta http-equiv="refresh" content="{interval}">' if live else ""
    badge = " ".join(f"<span>{_e(k)}={v}</span>" for k, v in sorted(goal_counts.items()))
    disk_text = (f"free {disk.get('free_gb')} GB · state {disk.get('state_mb')} MB"
                 if disk.get("free_gb") is not None else "disk n/a")
    budget = data.get("budget") or {}
    known_cost = data.get("accumulated_cost_usd")
    unpriced = data.get("unknown_cost_calls", 0)
    cost_text = f"${known_cost}" if known_cost is not None else "unknown"
    if unpriced:
        subtotal = f"${known_cost} reported" if known_cost else "unknown"
        cost_text = f"{subtotal} · {unpriced} unpriced call{'s' if unpriced != 1 else ''}"
    budget_text = (f"budget: tasks ≤ {budget.get('max_tasks', '?')}, "
                   f"cost ≤ ${budget.get('max_cost_usd', '?')}, "
                   f"time ≤ {budget.get('max_seconds', '?')}s"
                   if budget else "")
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">{refresh}
<title>OpticksAgent progress · {_e(data.get('milestone'))}</title><style>{CSS}</style></head>
<body>
<header>
<h1>OpticksAgent · {_e(data.get('milestone'))} <span class="st {_e(data.get('status'))}">{_e(data.get('status'))}</span></h1>
<div class="badges">
<span>head <code>{_e((data.get('integration_head') or '')[:12])}</code></span>
<span>base <code>{_e((data.get('base') or '')[:12])}</code></span>
<span>{_e(disk_text)}</span>
<span>cost <code>{_e(cost_text)}</code></span>
<span>{_e(budget_text)}</span>
{badge}
</div>
<div class="muted">generated {_e(data.get('generated_at'))} · state {_e(data.get('state'))}</div>
</header>
<main>
<h2>Goals</h2>{_goal_rows(data.get('goals', []))}
{_graphics_cards(data.get('goals', []))}
<h2>Agents</h2>{_agent_cards(data.get('agents', []))}
<h2>Gate results</h2>{_gate_rows(data.get('gates', []))}
<h2>Events</h2>{_event_rows(data.get('events', []))}
<h2>Policy decisions ({_e(data.get('policy', {}).get('blocked', 0))} blocked / {_e(data.get('policy', {}).get('total', 0))} total)</h2>
{_audit_rows(data.get('policy', {}))}
</main></body></html>"""


def write_snapshot(state, output=None):
    """Write dashboard.html next to the state; called on every transition."""
    state = Path(state)
    output = Path(output) if output else state / "dashboard.html"
    output.write_text(render_html(collect(state), live=False), encoding="utf8")
    return output


class _Handler(BaseHTTPRequestHandler):
    state = None
    interval = REFRESH_DEFAULT

    def do_GET(self):
        body = render_html(collect(self.state), live=True, interval=self.interval).encode("utf8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        return


def serve(state, port=8765, host="127.0.0.1", interval=REFRESH_DEFAULT):
    handler = type("Handler", (_Handler,), dict(state=Path(state).resolve(), interval=interval))
    server = ThreadingHTTPServer((host, port), handler)
    try:
        server.serve_forever()
    finally:
        server.server_close()


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--interval", type=float, default=REFRESH_DEFAULT)
    parser.add_argument("--once", type=Path, help="write one static snapshot and exit")
    args = parser.parse_args(argv)
    if not args.state.is_dir():
        raise SystemExit("missing state directory: " + str(args.state))
    if args.once:
        path = write_snapshot(args.state, args.once)
        print(path)
        return 0
    print(f"http://{args.host}:{args.port}/ (state {args.state})", flush=True)
    serve(args.state, args.port, args.host, args.interval)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
