"""Exclusive Android lab lease with explicit refresh permission and recovery."""
import argparse
import json
from pathlib import Path
import re
import shlex
import subprocess
import time
import uuid

from tools.agent.experiment import digest


class Android:
    def __init__(self, serial, state):
        if not re.fullmatch(r"[A-Za-z0-9_.:-]+", serial):
            raise ValueError("invalid serial")
        self.serial = serial
        self.state = Path(state)
        self.state.mkdir(parents=True, exist_ok=True)
        self.lock = self.state / (serial.encode().hex() + ".lease")

    def adb(self, *args):
        return subprocess.check_output(["adb", "-s", self.serial, *args], timeout=120,
                                       encoding="utf8", errors="replace").strip()

    def setting(self, name):
        return self.adb("shell", "settings", "get", "system", name)

    def restore(self):
        saved = json.loads(self.lock.read_text(encoding="utf8"))
        if saved["serial"] != self.serial:
            raise ValueError("wrong device")
        for name, old in saved["settings"].items():
            if name not in ("peak_refresh_rate", "min_refresh_rate"):
                raise ValueError("invalid setting")
            if old == "null":
                self.adb("shell", "settings", "delete", "system", name)
            elif re.fullmatch(r"\d+(\.\d+)?", old):
                self.adb("shell", "settings", "put", "system", name, old)
            else:
                raise ValueError("bad saved refresh rate")
            if self.setting(name) != old:
                raise RuntimeError("refresh restore pending")
        self.lock.unlink()

    def installed_hash(self, package):
        paths = self.adb("shell", "pm", "path", package).splitlines()
        if len(paths) != 1 or not re.fullmatch(r"package:/[A-Za-z0-9_./=+~-]+", paths[0]):
            raise RuntimeError("expected a single installed APK")
        value = self.adb("shell", "sha256sum", paths[0][8:]).split()[0]
        if not re.fullmatch("[0-9a-f]{64}", value):
            raise RuntimeError("invalid APK digest")
        return value

    def present(self, package, seconds, out, pid, apk_hash):
        until = time.monotonic() + seconds
        stamps, refresh, temperatures = [], [], []
        surface = None
        next_log = 0
        with (out / "telemetry.jsonl").open("x", encoding="utf8") as log:
            while time.monotonic() < until:
                if surface is None:
                    layers = self.adb("shell", "dumpsys", "SurfaceFlinger", "--list")
                    matches = [s for s in layers.splitlines() if s.startswith(package + "/android.app.NativeActivity#")
                               or (package in s and "SurfaceView" in s and "BLAST" in s)]
                    if len(matches) == 1:
                        surface = matches[0]
                if time.monotonic() >= next_log:
                    if self.adb("shell", "pidof", "-s", package) != pid:
                        raise RuntimeError("app restarted during sample")
                    battery = self.adb("shell", "dumpsys", "battery")
                    match = re.search(r"(?m)^\s*temperature:\s*(-?\d+)", battery)
                    if not match:
                        raise RuntimeError("battery temperature unavailable")
                    temperatures.append(int(match[1]) / 10)
                    row = dict(at=time.time(), battery_c=temperatures[-1], display=self.adb("shell", "dumpsys", "display"),
                               thermal=self.adb("shell", "dumpsys", "thermalservice"))
                    print(json.dumps(row), file=log, flush=True)
                    next_log = time.monotonic() + 5
                if surface:
                    lines = self.adb("shell", "dumpsys SurfaceFlinger --latency " +
                                     shlex.quote(surface)).splitlines()
                    if lines and lines[0].isdigit() and int(lines[0]):
                        refresh.append(round(1e9 / int(lines[0]), 2))
                        times = sorted({int(r.split()[1]) for r in lines[1:] if len(r.split()) == 3
                                        and r.split()[1].isdigit() and 0 < int(r.split()[1]) < 2**63-1})
                        if times and stamps and times[0] > stamps[-1]:
                            raise RuntimeError("missing display overlap; discard this run")
                        if times and not stamps:
                            stamps.append(times[-1])  # exclude pre-lease history
                        else:
                            stamps.extend(t for t in times if not stamps or t > stamps[-1])
                time.sleep(.35)
        data = dict(id=uuid.uuid4().hex, pid=pid, apk_sha256=apk_hash, device=self.serial,
                    temperature_c=temperatures, temperature_source="battery", surface=surface,
                    refresh_hz=refresh, source="display",
                    intervals_ms=[(b-a)/1e6 for a,b in zip(stamps, stamps[1:])])
        if len(stamps) < 2:
            raise RuntimeError("no display evidence")
        return data

    def run(self, args):
        if not re.fullmatch(r"[\w.]+/[\w.]+", args.activity):
            raise ValueError("invalid activity")
        saved = {"serial": self.serial, "settings": {}}
        if args.allow_refresh:
            for name in ("min_refresh_rate", "peak_refresh_rate"):
                old = self.setting(name)
                if old != "null" and not re.fullmatch(r"\d+(\.\d+)?", old):
                    raise ValueError("cannot read original settings")
                saved["settings"][name] = old
        with self.lock.open("x", encoding="utf8") as handle:
            json.dump(saved, handle)
        try:
            args.out.mkdir(parents=True, exist_ok=False)
            for name in saved["settings"]:
                self.adb("shell", "settings", "put", "system", name, "60.0")
                if float(self.setting(name)) != 60:
                    raise RuntimeError("refresh not applied")
            if args.apk and "Success" not in self.adb("install", "-r", str(args.apk.resolve())):
                raise RuntimeError("install failed")
            package = args.activity.split("/")[0]
            apk_hash = self.installed_hash(package)
            if args.apk and apk_hash != digest(args.apk):
                raise RuntimeError("installed binary differs from requested APK")
            launch = self.adb("shell", "am", "start", "-W", "-n", args.activity)
            if "Status: ok" not in launch:
                raise RuntimeError(launch)
            pid = self.adb("shell", "pidof", "-s", args.activity.split("/")[0])
            if not pid.isdigit():
                raise RuntimeError("app not running")
            time.sleep(args.warmup)
            data = self.present(package, args.seconds, args.out, pid, apk_hash)
            if self.adb("shell", "pidof", "-s", package) != pid or self.installed_hash(package) != apk_hash:
                raise RuntimeError("invalid run: process or APK changed")
            (args.out / "app.log").write_text(self.adb("logcat", "-d", "--pid=" + pid), encoding="utf8")
        finally:
            self.restore()
        (args.out / "display.json").write_text(json.dumps(data), encoding="utf8")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--serial", required=True)
    p.add_argument("--state", type=Path, required=True)
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("recover")
    run = sub.add_parser("run")
    mode = run.add_mutually_exclusive_group(required=True)
    mode.add_argument("--apk", type=Path)
    mode.add_argument("--installed", action="store_true")
    run.add_argument("--activity", required=True)
    run.add_argument("--out", type=Path, required=True)
    run.add_argument("--warmup", type=int, default=0)
    run.add_argument("--seconds", type=int, default=660)
    run.add_argument("--allow-refresh", action="store_true")
    args = p.parse_args()
    device = Android(args.serial, args.state)
    if args.command == "recover":
        device.restore()
    else:
        device.run(args)


if __name__ == "__main__":
    main()
