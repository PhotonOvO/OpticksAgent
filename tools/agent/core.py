"""Owner contracts. Only the JSON Schema subset used in validation/schemas is needed."""
import json
from pathlib import Path
import re

SCHEMAS = Path(__file__).resolve().parents[2] / "validation/schemas"
TYPES = {"array": list, "string": str, "boolean": bool, "integer": int, "object": dict}


def validate(value, schema, loc="$"):
    if type(value) is not TYPES[schema["type"]]:
        raise ValueError(f"{loc}: expected {schema['type']}")
    if isinstance(value, dict):
        for k in schema.get("required", []):
            if k not in value:
                raise ValueError(f"{loc}: missing {k}")
        for k, v in value.items():
            if "propertyNames" in schema:
                validate(k, schema["propertyNames"], loc)
            sub = schema.get("properties", {}).get(k, schema["additionalProperties"])
            if not sub:
                raise ValueError(f"{loc}: unexpected {k}")
            validate(v, sub, loc + "." + k)
    elif isinstance(value, list):
        if len(value) < schema["minItems"]:
            raise ValueError(f"{loc}: empty")
        if schema.get("uniqueItems") and len(set(map(json.dumps, value))) != len(value):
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
