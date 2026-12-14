"""Observe Demo through process exit, including static destruction after main returns."""
import os
import re
import signal
import subprocess
import time

MARKERS = (b"[CSM_AUTOMATION] marker=complete ", b"[MGIP_SHUTDOWN] begin",
           b"[MGIP_SHUTDOWN] app-released")
MARKER = re.compile(b"|".join(map(re.escape, MARKERS)))
PROGRESS = re.compile(rb"\[CSM_AUTOMATION\] marker=([a-z-]+)\s")
PHASES = ("render", "leaving_loop", "app_shutdown", "process_exit")
FATAL = re.compile(rb"EXC_BAD_ACCESS|EXCEPTION_ACCESS_VIOLATION|segmentation fault|"
                   rb"abnormal program termination|terminate called|libc\+\+abi: terminating|"
                   rb"ERROR: (?:Address|Leak|Thread)Sanitizer|double free|"
                   rb"pointer being freed was not allocated|device lost|GPU hang\b", re.I)


def wait_for_exit(proc, log, total_timeout, shutdown_timeout, evidence, *, compute=False):
    """Poll the merged log, never use completion markers as a substitute for wait()."""
    markers = (b"[GPUHarness] complete", *MARKERS[1:]) if compute else MARKERS
    marker = re.compile(b"|".join(map(re.escape, markers))) if compute else MARKER
    start = time.monotonic()
    times = []
    tail = b""
    issue = None
    evidence.update(pid=proc.pid, timeout_s=total_timeout, shutdown_timeout_s=shutdown_timeout)
    with log.open("rb") as reader:
        while True:
            code = proc.poll()
            chunk = reader.read()
            now = time.monotonic()
            data = tail + chunk
            for match in PROGRESS.finditer(data):
                if match.end() > len(tail):
                    evidence["last_render_marker"] = match.group(1).decode()
            for match in marker.finditer(data):
                if match.end() <= len(tail):
                    continue
                if len(times) == len(MARKERS) or match.group() != markers[len(times)]:
                    issue = "duplicate or out-of-order shutdown markers"
                else:
                    times.append(now)
            if times and (fatal := FATAL.search(data)):
                issue = fatal.group().decode(errors="replace")
            tail = data[-128:]
            remaining = total_timeout - (now - start)
            if times:
                remaining = min(remaining, shutdown_timeout - (now - times[0]))
            if code is not None or remaining <= 0:
                break
            try:
                proc.wait(timeout=min(0.01, remaining))
            except subprocess.TimeoutExpired:
                pass

    evidence.update(last_phase=PHASES[len(times)], elapsed_s=now - start,
                    markers_s={key: t - start for key, t in
                               zip(("render_complete", "shutdown_begin", "app_released"), times)},
                    shutdown_s=now - times[0] if times else None)
    if code is None:
        issue = f"timeout during {evidence['last_phase']}"
        evidence["timeout_kind"] = ("shutdown" if times and times[0] + shutdown_timeout
                                    < start + total_timeout else "total")
    elif code != 0:
        if os.name == "posix" and code < 0:
            evidence["signal"] = signal.Signals(-code).name
        elif os.name == "nt":
            evidence["windows_exit_hex"] = f"0x{code & 0xffffffff:08X}"
        issue = f"exit {code} during {evidence['last_phase']}"
    elif len(times) != len(MARKERS):
        issue = "missing shutdown marker after " + evidence["last_phase"]
    evidence.update(issue=issue, status="FAIL" if issue else "PASS")
    if code is None:
        raise subprocess.TimeoutExpired(proc.args, total_timeout)
    return code
