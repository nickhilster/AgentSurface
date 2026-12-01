import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeConfig } from "../config.js";
import { writeModelMeta } from "../lib/modelVersion.js";
import { DEFAULT_CONFIG } from "../types/config.js";
import type { CanonicalSiteModel, RouteRecord } from "../types/model.js";
import { runValidate, writeValidationReport } from "./validate.js";

/**
 * Drift Severity & Review Protocol v1 — converged with DeepSeek review.
 * Fixture intentionally produces one blocking failure: llms.txt points at
 * a missing /missing.md. discovery-integrity is warning by default, so we
 * baseline that check/path. For blocking-baseline tests we use the drift
 * no-server failure (check drift, path "*") which is blocking.
 */
describe("Review Protocol v1", () => {
  let repoRoot: string;
  beforeEach(() => { repoRoot = mkdtempSync(join(tmpdir(), "agentsurface-review-test-")); });
  afterEach(() => { rmSync(repoRoot, { recursive: true, force: true }); });

  const aboutRoute: RouteRecord = {
    path: "/about", classification: "public-static", contentType: "page",
    sourceFiles: ["app/about/page.tsx"], agentReadableAlternate: null, canonicalUrl: null,
    dynamicSegments: [], redirectsTo: null, contentBoundaryTag: "main", provenance: [], confidence: 1,
  };

  function fixture() {
    writeConfig(repoRoot, { ...DEFAULT_CONFIG, site: { name: "Test Site", hostnames: [] } });
    const modelDir = join(repoRoot, ".agentsurface", "model");
    mkdirSync(modelDir, { recursive: true });
    const model: CanonicalSiteModel = {
      version: "0.2", generatedAt: new Date().toISOString(),
      site: { name: "Test Site", framework: "next-app-router", frameworkConfidence: 1, rootDir: repoRoot, hostnames: [] },
      routes: [aboutRoute], entities: [], catalogs: [], capabilities: [], constraints: [], provenance: [], unknowns: [],
    };
    writeModelMeta(repoRoot, model);
    writeFileSync(join(modelDir, "routes.json"), JSON.stringify([aboutRoute]), "utf-8");
    const pub = join(repoRoot, "public"); mkdirSync(pub, { recursive: true });
    writeFileSync(join(pub, "llms.txt"), "# Test Site\n", "utf-8");
  }

  function writeBaseline(entries: unknown[]) {
    writeFileSync(join(repoRoot, "agentsurface.baseline.json"), JSON.stringify({ version: "1", entries }), "utf-8");
  }

  const NOW = new Date("2026-12-01T12:00:00Z");
  // No --server and no acknowledgement => blocking drift failure at path "*"
  const driftEntry = { check: "drift", path: "*", reason: "known, tracked separately", owner: "nik", expiresAt: "2027-01-01T00:00:00Z" };

  it("assigns severity, suggested fix and owner hint to failures", async () => {
    fixture();
    const result = await runValidate({ repoRoot, now: NOW });
    const drift = result.failures.find((f) => f.check === "drift");
    expect(drift?.severity).toBe("blocking");
    expect(drift?.suggestedFix).toBeTruthy();
    expect(drift?.ownerHint).toBeTruthy();
    expect(result.review).toBe("block");
  });

  it("unexpired baseline downgrades blocking to warning/baselined and does not block review", async () => {
    fixture();
    writeBaseline([driftEntry]);
    const result = await runValidate({ repoRoot, now: NOW });
    const drift = result.failures.find((f) => f.check === "drift");
    expect(drift?.baselined).toBe(true);
    expect(drift?.severity).toBe("warning");
    expect(result.severityCounts.blocking).toBe(0);
    expect(result.severityCounts.baselined).toBe(1);
    expect(result.review).toBe("warn");
    expect(result.baseline.active).toHaveLength(1);
  });

  it("expired baseline restores blocking and emits a baseline-expired info audit record, not a second blocking failure", async () => {
    fixture();
    writeBaseline([{ ...driftEntry, expiresAt: "2026-01-01T00:00:00Z" }]);
    const result = await runValidate({ repoRoot, now: NOW });
    const drift = result.failures.find((f) => f.check === "drift" && f.path === "*");
    expect(drift?.severity).toBe("blocking");
    expect(result.review).toBe("block");
    expect(result.baseline.expired).toHaveLength(1);
    const audit = result.records.find((r) => r.check === "baseline-expired");
    expect(audit?.severity).toBe("info");
    expect(result.severityCounts.blocking).toBe(1);
  });

  it("malformed baseline is a blocking baseline-config failure", async () => {
    fixture();
    writeFileSync(join(repoRoot, "agentsurface.baseline.json"), "{ not json", "utf-8");
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true, now: NOW });
    expect(result.failures).toContainEqual(expect.objectContaining({ check: "baseline-config", severity: "blocking" }));
    expect(result.review).toBe("block");
  });

  it("baseline entries missing required fields are malformed", async () => {
    fixture();
    writeBaseline([{ check: "drift", path: "*" }]);
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true, now: NOW });
    expect(result.failures.some((f) => f.check === "baseline-config")).toBe(true);
  });

  it("unknown queue groups unchecked records and report is v0.2 with backward-compatible summary", async () => {
    fixture();
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true, now: NOW });
    expect(result.unknownQueue.length).toBeGreaterThan(0);
    expect(result.unknownQueue).toEqual(result.unchecked);
    const { path } = writeValidationReport(repoRoot, result);
    const report = JSON.parse(readFileSync(path, "utf-8"));
    expect(report.version).toBe("0.2");
    expect(report.summary).toMatchObject({ review: result.review, unknown: result.unknownQueue.length });
    expect(typeof report.summary.pass).toBe("number");
    expect(report.records).toEqual(result.records);
    expect(report.unknownQueue).toEqual(result.unknownQueue);
  });

  it("baselined record carries effective severity in severity and raw in originalSeverity", async () => {
    fixture();
    writeBaseline([driftEntry]);
    const result = await runValidate({ repoRoot, now: NOW });
    const drift = result.failures.find((f) => f.check === "drift");
    expect(drift?.severity).toBe("warning");
    expect(drift?.originalSeverity).toBe("blocking");
  });

  it("duplicate baseline entries are malformed/blocking", async () => {
    fixture();
    writeBaseline([driftEntry, driftEntry]);
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true, now: NOW });
    expect(result.failures.some((f) => f.check === "baseline-config" && f.severity === "blocking")).toBe(true);
  });

  it("orphaned baseline entry is surfaced as info, not blocking", async () => {
    fixture();
    writeBaseline([{ check: "drift", path: "/no-such-failure", reason: "stale", owner: "nik", expiresAt: "2027-01-01T00:00:00Z" }]);
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true, now: NOW });
    expect(result.baseline.orphaned).toHaveLength(1);
    expect(result.records).toContainEqual(expect.objectContaining({ check: "baseline-orphaned", severity: "info" }));
    expect(result.severityCounts.blocking).toBe(0);
  });

  it("expiry boundary: expiresAt exactly equal to now is expired", async () => {
    fixture();
    writeBaseline([{ ...driftEntry, expiresAt: NOW.toISOString() }]);
    const result = await runValidate({ repoRoot, now: NOW });
    expect(result.baseline.expired).toHaveLength(1);
    expect(result.review).toBe("block");
  });

  it("discovery-integrity defaults to warning, not blocking", async () => {
    fixture();
    // Remove llms.txt -> discovery-integrity failure
    rmSync(join(repoRoot, "public", "llms.txt"));
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true, now: NOW });
    const disc = result.failures.find((f) => f.check === "discovery-integrity");
    expect(disc?.severity).toBe("warning");
  });
});
