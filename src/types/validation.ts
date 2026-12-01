export type ValidationStatus = "pass" | "fail" | "unchecked";

/** Drift Severity & Review Protocol v1 — see docs/REVIEW_PROTOCOL.md */
export type Severity = "blocking" | "warning" | "info";

export interface BaselineRef {
  reason: string;
  owner: string;
  expiresAt: string;
  expired?: boolean;
}

export interface ValidationRecord {
  check: string;
  path: string;
  status: ValidationStatus;
  detail: string;
  severity?: Severity;
  /** Raw severity before baseline downgrade. `severity` is always the effective severity. */
  originalSeverity?: Severity;
  suggestedFix?: string;
  ownerHint?: string;
  baselined?: boolean;
  baseline?: BaselineRef;
}
