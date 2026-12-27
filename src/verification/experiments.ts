import { ensure } from "../domain.js";
import { compareFiles } from "./metrics.js";

type Result = ReturnType<typeof compareFiles>;

function order(a: Result, b: Result) {
  const left = a.timing.candidate,
    right = b.timing.candidate;
  return (
    left.p50 - right.p50 ||
    left.p95 - right.p95 ||
    a.quality.rmse - b.quality.rmse ||
    a.quality.maxAbs - b.quality.maxAbs ||
    (a.candidateRevision < b.candidateRevision
      ? -1
      : a.candidateRevision > b.candidateRevision
        ? 1
        : 0)
  );
}

// Ranking is advisory. Never write an integration ref or update an approval.
export function rankCandidates(
  baseline: string,
  candidates: string[],
  policy: string,
) {
  ensure(candidates.length > 0, "At least one candidate is required");
  // Establish the reference independently of the first candidate. The baseline
  // need not improve on itself, but must be valid and within the noise limit.
  const anchor = compareFiles(baseline, baseline, policy);
  const { baseline: manifest, baselineImage, policy: limits } = anchor.hashes;
  ensure(
    manifest === anchor.hashes.candidate &&
      baselineImage === anchor.hashes.candidateImage,
    "Baseline changed during validation",
  );
  ensure(
    !anchor.failures.includes("baselineNoise"),
    "Excessive baseline noise",
  );

  function sameReference(h: Result["hashes"]) {
    ensure(
      h.baseline === manifest &&
        h.baselineImage === baselineImage &&
        h.policy === limits,
      "Baseline or policy changed during ranking",
    );
  }
  const results = candidates.map((path) => {
    let report: Result;
    try {
      report = compareFiles(baseline, path, policy);
    } catch (error) {
      // Do not embed untrusted input, local paths or full validation logs.
      if (error instanceof SyntaxError) return "invalidJson";
      if (error instanceof Error && error.name === "ZodError")
        return "invalidSchema";
      if (
        error instanceof Error &&
        error.message === "Measurement conditions differ"
      )
        return "incomparableMeasurements";
      if (error instanceof Error && error.message === "Too few timing samples")
        return "tooFewSamples";
      return "unreadableOrInvalidFile";
    }
    sameReference(report.hashes);
    return report;
  });
  // An unreadable or incompatible reference may also cause a candidate to fail.
  if (results.some((r) => typeof r === "string"))
    sameReference(compareFiles(baseline, baseline, policy).hashes);

  return orderReports(anchor, results);
}

// The trial controller supplies immutable reports already recomputed by
// verify(). Do not reopen mutable files between verification and ranking.
export function orderReports(anchor: Result, results: (Result | string)[]) {
  const { baseline: manifest, baselineImage, policy: limits } = anchor.hashes;
  const counts = new Map<string, number>();
  for (const r of results) {
    if (typeof r === "string") continue;
    ensure(
      r.hashes.baseline === manifest &&
        r.hashes.baselineImage === baselineImage &&
        r.hashes.policy === limits,
      "Mismatched trial references",
    );
    counts.set(r.candidateRevision, (counts.get(r.candidateRevision) ?? 0) + 1);
  }
  const eligible: Result[] = [];
  const entries = results.map((report, index) => {
    if (typeof report === "string")
      return {
        index,
        revision: null,
        eligible: false,
        failures: ["invalidEvidence"],
        reason: report,
      };
    const {
      candidateRevision: revision,
      candidateRunId: runId,
      quality,
      timing,
      hashes,
    } = report;
    const failures = [...report.failures];
    if (revision === anchor.baselineRevision) failures.push("baselineRevision");
    if (counts.get(revision)! > 1) failures.push("duplicateRevision");
    const passes = report.pass && failures.length === 0;
    if (passes) eligible.push(report);
    return {
      index,
      revision,
      runId,
      eligible: passes,
      failures,
      quality,
      timing,
      hashes: {
        candidate: hashes.candidate,
        candidateImage: hashes.candidateImage,
      },
    };
  });
  const ranking = eligible.sort(order).map((r) => r.candidateRevision);
  return {
    winner: ranking[0] ?? null,
    ranking,
    entries,
    baselineRevision: anchor.baselineRevision,
    environment: anchor.environment,
    policy: anchor.policy,
    hashes: { baseline: manifest, baselineImage, policy: limits },
  };
}
