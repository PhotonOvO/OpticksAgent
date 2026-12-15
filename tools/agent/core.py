"""Owner contracts. Only the JSON Schema subset used in validation/schemas is needed."""
import json
from pathlib import Path
import re

SCHEMAS = Path(__file__).resolve().parents[2] / "validation/schemas"
TYPES = {"array": list, "string": str, "boolean": bool, "integer": int, "object": dict}


def validate(value, schema, loc="$"):
    kind = schema["type"]
    if kind == "number":
        if type(value) not in (int, float):
            raise ValueError(f"{loc}: expected number")
        if not schema["minimum"] <= value <= schema["maximum"]:
            raise ValueError(f"{loc}: out of range")
        return
    if type(value) is not TYPES[kind]:
        raise ValueError(f"{loc}: expected {kind}")
    if "enum" in schema and value not in schema["enum"]:
        raise ValueError(f"{loc}: expected one of {schema['enum']}")
    if isinstance(value, dict):
        required = list(schema.get("required", []))
        for field, dependencies in schema.get("dependentRequired", {}).items():
            if field in value:
                required.extend(dependencies)
        for k in required:
            if k not in value:
                raise ValueError(f"{loc}: missing {k}")
        for k, v in value.items():
            if "propertyNames" in schema:
                validate(k, schema["propertyNames"], loc + "." + k)
            sub = schema.get("properties", {}).get(k, schema["additionalProperties"])
            if not sub:
                raise ValueError(f"{loc}: unexpected {k}")
            validate(v, sub, loc + "." + k)
    elif isinstance(value, list):
        if len(value) < schema["minItems"]:
            raise ValueError(f"{loc}: empty")
        if schema.get("uniqueItems") and len({json.dumps(v, sort_keys=True) for v in value}) != len(value):
            raise ValueError(f"{loc}: duplicate")
        for i, item in enumerate(value):
            validate(item, schema["items"], f"{loc}[{i}]")
    elif isinstance(value, str):
        if not value.strip() or not re.fullmatch(schema.get("pattern", r"(?s).*"), value):
            raise ValueError(f"{loc}: invalid string")
    elif type(value) is int and not schema["minimum"] <= value <= schema["maximum"]:
        raise ValueError(f"{loc}: out of range")


def relative(name):
    if (not re.fullmatch(r"[a-zA-Z0-9_. /+-]+", name) or
            any(p in ("", ".", "..") or p.endswith((" ", ".")) or p.startswith(".")
                for p in name.split("/"))):
        raise ValueError("unsafe path: " + name)
    return name


def policy_checks(policy):
    validate(policy, json.loads((SCHEMAS / "policy.json").read_text()))
    cases = dict(policy["checks"])
    for name, case in policy["checks"].items():
        if name == "runtime.bound.metal" or "bound_capture" in case:
            if (name != "runtime.bound.metal" or case != {"bound_capture": True}
                    or "build.project" not in cases):
                raise ValueError("runtime.bound.metal requires the built-in project build")
            cases[name] = {"platform": "darwin", "bound_capture": True}
            continue
        if name == "build.project" or "project_build" in case:
            if name != "build.project" or case != {"project_build": True}:
                raise ValueError("build.project must use the built-in full project build")
            from tools.validation.project import project_case
            cases[name] = project_case()
            continue
        if name.lower() in ("work", "environment.json", "review.json", "manifest.json",
                            "implement.log", "review.log", "result.json"):
            raise ValueError("reserved check name")
        if ("steps" in case) == ("blocked" in case):
            raise ValueError(name + ": provide steps or blocked reason")
        for file in case.get("outputs", []):
            relative(file)
            if file == "result.json" or re.fullmatch(r"\d+\.log", file):
                raise ValueError("reserved output: " + file)
    return cases


def ordered(plan, checks):
    validate(plan, json.loads((SCHEMAS / "plan.json").read_text()))
    if plan["authorized"] and plan["base"] == "HEAD":
        raise ValueError("authorization needs a pinned commit")
    by_id = {task["id"]: task for task in plan["tasks"]}
    if len(by_id) != len(plan["tasks"]):
        raise ValueError("duplicate task")
    required = set(plan["milestone_checks"])
    for task in by_id.values():
        required.update(task["required_checks"])
        for file in task["allowed_paths"] + task["context"]:
            relative(file)
        for file in task["allowed_paths"]:
            if file.split("/")[0].lower() in ("tests", "tools", "roadmap", "validation", "resources") \
                    or Path(file).name.lower() in ("agents.md", "agent.md"):
                raise ValueError("protected path: " + file)
    if required - checks.keys():
        raise ValueError("unknown checks: " + str(sorted(required - checks.keys())))
    done = {}
    while len(done) < len(by_id):
        ready = [t for k, t in by_id.items() if k not in done and
                 set(t["dependencies"]) <= done.keys()]
        if not ready:
            raise ValueError("cycle or missing dependency")
        done.update((t["id"], t) for t in ready)
    return list(done.values())


def validate_goal_config(doc):
    """Validate the goal schema and routes without requiring a project policy."""
    validate(doc, json.loads((SCHEMAS / "goals.json").read_text(encoding="utf8")))
    # Enforce the two default-or-explicit-role alternatives in goals.json.
    roles = doc.get("roles", {})
    for default, names in (("model", ("qa", "engineer")),
                           ("review_model", ("reviewer", "investigator"))):
        for name in names:
            if default not in doc and name not in roles:
                raise ValueError(f"$: missing {default} or roles.{name}")
    for name, config in roles.items():
        primary = {"runtime": config["runtime"], "model": config["model"]}
        if primary in config.get("fallback", []):
            raise ValueError(f"$.roles.{name}.fallback: duplicate primary runtime and model")
    if any("graphics" in goal for goal in doc["goals"]):
        investigator = roles.get("investigator", {"runtime": "pi"})
        if any(route["runtime"] != "pi" for route in
               [investigator, *investigator.get("fallback", [])]):
            raise ValueError("graphics requires Pi for investigator and all its fallbacks")


def goals(doc, checks):
    """Validate a goals document and return goals in dependency/priority order.

    The owner freezes the goal list; the macro controller may not widen it. Every
    path is checked with the same rules a task contract uses, allowed paths may
    never sit in the protected domains, test globs must stay under tests/, and
    every named check must exist in the policy (an acceptance check may be
    blocked at runtime, which defers the goal instead of failing the contract).
    """
    validate_goal_config(doc)
    if doc["authorized"] and doc["base"] == "HEAD":
        raise ValueError("authorization needs a pinned commit")
    by_id = {}
    for goal in doc["goals"]:
        if goal["id"] in by_id:
            raise ValueError("duplicate goal")
        by_id[goal["id"]] = goal
        for file in goal["allowed_paths"] + goal["context"]:
            relative(file)
        for file in goal["allowed_paths"]:
            if file.split("/")[0].lower() in ("tests", "tools", "roadmap", "validation", "resources") \
                    or Path(file).name.lower() in ("agents.md", "agent.md"):
                raise ValueError("protected path: " + file)
        for glob in goal["test_globs"]:
            if (not glob.startswith("tests/") or ".." in glob or
                    not re.fullmatch(r"[a-zA-Z0-9_./*-]+", glob)):
                raise ValueError("unsafe test glob: " + glob)
    for goal in doc["goals"]:
        if set(goal["dependencies"]) - by_id.keys():
            raise ValueError("unknown dependency of " + goal["id"])
    required = set(doc["milestone_checks"])
    for goal in by_id.values():
        required.update(goal["acceptance"])
        required.update(goal["checks"])
    if required - checks.keys():
        raise ValueError("unknown checks: " + str(sorted(required - checks.keys())))
    done, result = {}, []
    while len(result) < len(by_id):
        ready = [g for g in by_id.values() if g["id"] not in done
                 and set(g["dependencies"]) <= done.keys()]
        if not ready:
            raise ValueError("goal dependency cycle or missing dependency")
        ready.sort(key=lambda g: (g["priority"], g["id"]))
        pick = ready[0]
        done[pick["id"]] = pick
        result.append(pick)
    return result
