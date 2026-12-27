import { correlate, pin } from "./source.mjs";

const integer = (n) => Number.isSafeInteger(n) && n >= 0;
const label = (s) =>
  typeof s === "string" && /^[a-zA-Z0-9_. -]{1,80}$/.test(s) ? s.trim() : "";
const adapters = ["renderdoc", "gpudebug", "xctrace", "metalperftrace"];

function bindingName(adapter, name) {
  if (adapter === "gpudebug" && typeof name === "string") {
    // Metal rows contain "tex[0] Albedo @tex12 ...". Never forward the
    // description after the identifier: it may include resource paths.
    const m = /^[A-Za-z_]\w*\[\d+\]\s+([A-Za-z_]\w{0,79})(?:\s|$)/.exec(name);
    if (m) return m[1];
  }
  return label(name);
}

function dependencies(frame, passes) {
  // Labels can repeat. Only link uniquely named passes in the saved range.
  const names = new Map();
  for (const [i, pass] of frame.passes.entries()) {
    if (pass.name) names.set(pass.name, names.has(pass.name) ? -1 : i);
  }
  const edges = [];
  for (const edge of frame.signals?.edges ?? []) {
    const from = names.get(edge.from),
      to = names.get(edge.to);
    if (!(from >= 0 && to > from && to < passes.length)) continue;
    const resources = [
      ...new Set(edge.resources.filter((x) => integer(x) && x > 0)),
    ].slice(0, 8);
    if (resources.length) edges.push({ from, to, resources });
    if (edges.length === 12) break;
  }
  return edges;
}

// Projection only. Do not copy whole objects or forward tool/model output.
function collectEvents(frame) {
  const events = new Map();
  const add = (eid, entry, bindings = []) => {
    if (!integer(eid) || events.size >= 16) return;
    const prior = events.get(eid);
    const names = new Set(prior?.bindings ?? []);
    for (const raw of bindings) {
      if (names.size >= 8) break;
      const name = label(raw);
      if (name) names.add(name);
    }
    events.set(eid, {
      eid,
      entry: prior?.entry || label(entry),
      bindings: [...names],
    });
  };
  // Trace detail tables can contain process and file information. They are
  // not shader binding lists, even when represented by the same row type.
  if (frame.adapter === "renderdoc" || frame.adapter === "gpudebug") {
    for (const detail of [frame, ...(frame.details ?? [])]) {
      add(
        detail.event?.eid,
        detail.shader?.entry,
        detail.bindings?.rows?.map((b) => bindingName(frame.adapter, b.name)),
      );
    }
    for (const sample of frame.signals?.samples ?? [])
      add(sample.eid, sample.entry, sample.bindings);
  }
  add(frame.event?.eid);
  for (const d of frame.duration?.top ?? []) add(d.eid);
  for (const d of frame.draws ?? []) add(d.eid);
  return [...events.values()];
}

export function diagnostic(frame, revision, locations = []) {
  const { adapter, sha256 } = frame;
  const api = label(
    /^Metal \/ (PerfTrace|Instruments|Apple Trace)$/.test(frame.api)
      ? frame.api.replace(" / ", " ")
      : frame.api,
  );
  if (
    !adapters.includes(adapter) ||
    !api ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    typeof revision !== "string" ||
    !/^[0-9a-f]{40}$/.test(revision)
  )
    throw Error("BAD_DIAGNOSTIC");
  const usable = frame.passes.filter(
    (p) => integer(p.begin) && integer(p.end) && p.begin <= p.end,
  );
  const passes = usable
    .slice(0, 32)
    .map(({ name, begin, end }) => ({ name: label(name), begin, end }));
  const events = collectEvents(frame);
  if (!passes.length && !events.length) throw Error("BAD_DIAGNOSTIC");
  const names = new Set([
    ...passes.map((p) => p.name),
    ...events.flatMap((e) => [e.entry, ...e.bindings]),
  ]);
  const result = {
    kind: "opticks.gpu-diagnostic.v1",
    match: "declared-match",
    revision,
    sha256,
    adapter,
    api,
    passes,
    events,
    dependencies:
      usable.length === frame.passes.length ? dependencies(frame, passes) : [],
    locations: locations
      .filter(
        ({ symbol, path, line }) =>
          names.has(symbol) &&
          /^[A-Za-z_]\w{5,79}$/.test(symbol) &&
          typeof path === "string" &&
          /^[A-Za-z0-9_./-]{1,200}$/.test(path) &&
          path
            .split("/")
            .every(
              (part) =>
                part && !part.endsWith(".") && part.toLowerCase() !== ".git",
            ) &&
          integer(line) &&
          line > 0,
      )
      .slice(0, 12)
      .map(({ symbol, path, line }) => ({ symbol, path, line })),
  };
  if (Buffer.byteLength(JSON.stringify(result)) > 24 * 1024)
    throw Error("BAD_DIAGNOSTIC");
  return result;
}

export async function bindDiagnostic(frame, { source, revision }, prior) {
  if (typeof revision !== "string" || !/^[a-f0-9]{7,40}$/i.test(revision))
    throw Error("BAD_CONTEXT");
  const ref = await pin(source, revision);
  if (
    ref.status !== "declared-match" ||
    (prior && (prior.head !== ref.head || prior.status === "revision-mismatch"))
  )
    throw Error("REVISION_MISMATCH");
  const snapshot = diagnostic(frame, ref.head);
  const locations = [];
  const { summary } = await correlate(
    ref,
    { passes: snapshot.passes, signals: { samples: snapshot.events } },
    locations,
  );
  if (summary.status === "scan-failed") throw Error("SOURCE_SCAN_FAILED");
  return diagnostic(frame, ref.head, locations);
}
