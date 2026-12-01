import type { Severity } from "../types/validation.js";

/**
 * Single severity table for the Drift Severity & Review Protocol v1.
 * Converged with DeepSeek review (2026-12-01):
 * - Most truth/safety failures are blocking.
 * - discovery-integrity is warning by default: not every repo requires
 *   llms.txt / a manifest. A future config opt-in (discovery.required)
 *   may escalate it; v1 does not invent that config.
 * - unchecked is not a severity — it goes to the unknown queue.
 */
const SEVERITY_BY_CHECK: Record<string, Severity> = {
  "catalog-destination": "blocking",
  "route-parity": "blocking",
  "ownership-safety": "blocking",
  "drift": "blocking",
  "route-reachability": "blocking",
  "capability-truthfulness": "blocking",
  "discovery-integrity": "warning",
  "baseline-config": "blocking",
  "baseline-expired": "info",
};

export function severityForCheck(check: string): Severity {
  return SEVERITY_BY_CHECK[check] ?? "blocking";
}

const FIX_BY_CHECK: Record<string, string> = {
  "catalog-destination": "Fix the entity's canonical destination so it resolves to an inspected public route, or remove the invalid destination.",
  "route-parity": "Re-run inspect/generate so the model and generated output match the current routes, or remove stale generated output.",
  "ownership-safety": "Restore the AgentSurface ownership header/manifest metadata, or claim the file as human-owned and exclude it from generation.",
  "discovery-integrity": "Create or repair the referenced discovery file (llms.txt / route manifest), or remove the stale reference.",
  "drift": "Re-run generate against the live server so generated output matches current source content.",
  "route-reachability": "Restore the canonical route on the server, or update the model if the route was intentionally removed.",
  "capability-truthfulness": "Do not claim a capability pass until truthfulness checking is implemented.",
  "baseline-config": "Fix agentsurface.baseline.json: valid JSON, entries with check, path, reason, owner and a valid future expiresAt date.",
  "baseline-expired": "Renew the baseline entry with a new expiresAt, or fix the underlying failure and remove the entry.",
};

export function suggestedFixForCheck(check: string): string {
  return FIX_BY_CHECK[check] ?? "Investigate the failure and update the source or model so they agree.";
}

const OWNER_BY_CHECK: Record<string, string> = {
  "catalog-destination": "catalog owner",
  "route-parity": "site maintainer",
  "ownership-safety": "site maintainer",
  "discovery-integrity": "site maintainer",
  "drift": "site maintainer",
  "route-reachability": "site maintainer",
  "capability-truthfulness": "AgentSurface maintainer",
  "baseline-config": "baseline owner",
  "baseline-expired": "baseline owner",
};

export function ownerHintForCheck(check: string): string {
  return OWNER_BY_CHECK[check] ?? "site maintainer";
}
