# Drift Severity & Review Protocol v1

Status: implemented on `feat/drift-severity-review-protocol-v1`
Origin: Muse × DeepSeek convergence review, 2026-12-01, building on
DeepSeek's AgentSurface improvement proposals (severity, baselines,
PR-native review artifacts, unknown queue). Field-level provenance is
explicitly v2 — it requires CSM schema and source-span changes.

## Problem

`validate` produced failures as `{check, path, message}` with no severity,
no owner, no suggested fix, and a v0.1 report of pass/fail/unchecked
counts only. Drift reports with no severity or ownership become noise
teams learn to ignore.

## Protocol

### 1. Severity on every failure
Every validation failure carries `severity`, `suggestedFix`, `ownerHint`,
and `explanation {expected, found}`. Severity lives in one table
(`src/lib/severity.ts`):

| Check | Severity |
|---|---|
| catalog-destination, route-parity, ownership-safety, drift, route-reachability, capability-truthfulness, baseline-config | blocking |
| discovery-integrity | warning (not every repo requires llms.txt/a manifest) |
| baseline-expired | info (audit record only) |

Unchecked checks are not a severity — they go to the unknown queue.

### 2. Human-owned baseline
Repo-root `agentsurface.baseline.json` (human-owned, source-controlled,
never written by validate; not inside generated `.agentsurface/` state):

```json
{ "version": "1", "entries": [
  { "check": "drift", "path": "*", "reason": "tracked separately",
    "owner": "nik", "expiresAt": "2027-01-01T00:00:00Z" }
] }
```

- Matching is exact `{check, path}` only in v1. No globs.
- `reason`, `owner`, `expiresAt` are mandatory. No indefinite baselines.
- An unexpired entry downgrades a blocking failure to `warning` and marks
  it `baselined` — surfaced in the report, never silently hidden.
- An expired entry restores the original blocking severity and emits a
  separate `baseline-expired` **info** audit record (owner/reason/expiry).
  It is not a second blocking failure — no double-counting.
- A malformed baseline file is a blocking `baseline-config` failure,
  never silently ignored.

See `agentsurface.baseline.example.json`.

Governance (DeepSeek merge review): **baseline changes require explicit
human approval, independent of the failing check** — an agent must never
effectively self-approve by editing the baseline. `.github/CODEOWNERS`
assigns the baseline file to the repo owner.

Invariants pinned in v1:
- `severity` on a record is always the **effective** severity after any
  baseline downgrade; `originalSeverity` carries the raw severity.
  Summary blocking/warning counts and the CLI exit code use effective
  severity only — v0.1 `pass/fail/unchecked` counts still count every
  fail record, baselined or not (schema *and* count semantics preserved).
- One baseline entry matches at most one failure. A key matching multiple
  failures is a blocking `baseline-config` failure and downgrades none.
- Duplicate `{check, path}` entries are malformed (blocking).
- Entries matching no failure are **orphaned**: surfaced as info in the
  report, never blocking.
- `expiresAt` is an instant: expiry is `expiresAt <= now`. Use a full
  ISO 8601 timestamp with timezone; a date-only string parses as UTC
  midnight, so it expires at the *start* of that day.
- `review: warn` is **not** a GO. The CLI exits 0 on warn, but a release
  still requires human acknowledgment of warnings/baselines.
- The unknown queue never blocks in v1; it is informational triage.
- `discovery-integrity` is warning-only in v1; a `discovery.required`
  opt-in to blocking is deferred, not implemented.

### 3. Review artifact v0.2
`writeValidationReport` now emits version `0.2`:

- `records` — same fields as v0.1, plus optional severity/fix/owner/baseline
- `unknownQueue` — all unchecked records, grouped for triage
- `baseline {active, expired}`
- `summary` — v0.1 `pass/fail/unchecked` kept, plus
  `blocking/warning/info/baselined/unknown` and `review`

Review decision: `block` if any blocking failure, else `warn` if any
warning/baselined/expired, else `pass`. The CLI exits 1 only on `block` —
a baselined-only run warns instead of failing CI.

## Out of scope for v1
Field-level provenance, glob baseline matching, CODEOWNERS-derived
owners, a `discovery.required` config opt-in, and splitting drift /
route-parity into identity-vs-descriptive sub-severities.
