import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BaselineRef } from "../types/validation.js";

/**
 * Human-owned drift baseline — Drift Severity & Review Protocol v1.
 *
 * Location (converged with DeepSeek review): repo-root
 * `agentsurface.baseline.json`, NOT inside `.agentsurface/` (which reads
 * as generated CSM state). Validate reads it, never writes it.
 *
 * Matching is exact {check, path} only in v1 — no globs.
 * Every entry must carry reason, owner and expiresAt. There is no
 * indefinite baseline.
 */
export interface BaselineEntry {
  check: string;
  path: string;
  reason: string;
  owner: string;
  expiresAt: string;
}

export interface BaselineLoad {
  entries: BaselineEntry[];
  /** Human-readable problem when the file exists but is malformed. */
  malformed: string | null;
  path: string;
}

export const BASELINE_FILENAME = "agentsurface.baseline.json";

export function baselinePath(repoRoot: string): string {
  return join(repoRoot, BASELINE_FILENAME);
}

export function loadBaseline(repoRoot: string): BaselineLoad {
  const path = baselinePath(repoRoot);
  if (!existsSync(path)) return { entries: [], malformed: null, path };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return { entries: [], malformed: `${BASELINE_FILENAME} is not valid JSON`, path };
  }
  const rawEntries = (parsed as { entries?: unknown })?.entries;
  if (!Array.isArray(rawEntries)) {
    return { entries: [], malformed: `${BASELINE_FILENAME} must contain an "entries" array`, path };
  }
  for (const [i, e] of rawEntries.entries()) {
    const entry = e as Partial<BaselineEntry>;
    if (!entry.check || !entry.path || !entry.reason || !entry.owner || !entry.expiresAt) {
      return { entries: [], malformed: `${BASELINE_FILENAME} entry ${i} is missing check, path, reason, owner or expiresAt`, path };
    }
    if (Number.isNaN(Date.parse(entry.expiresAt))) {
      return { entries: [], malformed: `${BASELINE_FILENAME} entry ${i} has an invalid expiresAt date`, path };
    }
  }
  const seen = new Set<string>();
  for (const e of rawEntries as BaselineEntry[]) {
    const key = `${e.check} ${e.path}`;
    if (seen.has(key)) {
      return { entries: [], malformed: `${BASELINE_FILENAME} has a duplicate entry for ${e.check} ${e.path}`, path };
    }
    seen.add(key);
  }
  return { entries: rawEntries as BaselineEntry[], malformed: null, path };
}

export function isExpired(entry: BaselineEntry, now: Date): boolean {
  return Date.parse(entry.expiresAt) <= now.getTime();
}

export function findBaselineEntry(entries: BaselineEntry[], check: string, path: string): BaselineEntry | undefined {
  return entries.find((e) => e.check === check && e.path === path);
}

export function toBaselineRef(entry: BaselineEntry, expired: boolean): BaselineRef {
  return { reason: entry.reason, owner: entry.owner, expiresAt: entry.expiresAt, expired };
}
