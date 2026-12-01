import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../config.js";
import { extractContentBoundary, htmlToMarkdown } from "../lib/htmlToMarkdown.js";
import { assertModelVersion } from "../lib/modelVersion.js";
import { OWNERSHIP_HEADER_PREFIX } from "../lib/ownership.js";
import { resolveCanonicalDestination } from "../lib/destinations.js";
import { findBaselineEntry, isExpired, loadBaseline, toBaselineRef, type BaselineEntry } from "../lib/baseline.js";
import { ownerHintForCheck, severityForCheck, suggestedFixForCheck } from "../lib/severity.js";
import type { EntityRecord, RouteRecord } from "../types/model.js";
import type { Severity, ValidationRecord } from "../types/validation.js";

export interface ValidateOptions {
  repoRoot: string;
  /** If provided, re-fetches live pages to check for content drift against generated output. */
  serverBaseUrl?: string;
  /**
   * Explicit operator acknowledgement that validate is intentionally running without
   * `serverBaseUrl`, and therefore without drift/reachability checking. Without this,
   * omitting serverBaseUrl is a validation failure rather than a silent, meaningless
   * pass — see §1.5.
   */
  acknowledgeNoServer?: boolean;
  /** Clock override for baseline expiry — used by tests for determinism. */
  now?: Date;
}

export interface ValidationFailure {
  check: "route-parity" | "discovery-integrity" | "ownership-safety" | "drift" | "route-reachability" | "catalog-destination" | "capability-truthfulness" | "baseline-config" | "baseline-expired";
  path: string;
  message: string;
  severity?: Severity;
  originalSeverity?: Severity;
  explanation?: { expected?: string; found?: string };
  suggestedFix?: string;
  ownerHint?: string;
  baselined?: boolean;
  baseline?: { reason: string; owner: string; expiresAt: string; expired?: boolean };
}

/** A check that could not be completed — distinct from both pass and fail. See §1.4. */
export interface UncheckedRecord {
  check: string;
  path: string;
  reason: string;
}

export type ReviewDecision = "block" | "warn" | "pass";

export interface ValidateResult {
  failures: ValidationFailure[];
  unchecked: UncheckedRecord[];
  records: ValidationRecord[];
  checkedGeneratedFiles: number;
  checkedDiscoveryLinks: number;
  /** Review Protocol v1: unchecked grouped for human triage. */
  unknownQueue: UncheckedRecord[];
  baseline: { active: BaselineEntry[]; expired: BaselineEntry[]; orphaned: BaselineEntry[] };
  severityCounts: { blocking: number; warning: number; info: number; baselined: number };
  review: ReviewDecision;
}

export async function runValidate(opts: ValidateOptions): Promise<ValidateResult> {
  const config = loadConfig(opts.repoRoot); // ensures init has run; throws otherwise
  assertModelVersion(opts.repoRoot);

  const modelPath = join(opts.repoRoot, ".agentsurface", "model", "routes.json");
  if (!existsSync(modelPath)) {
    throw new Error(`No model found at ${modelPath}. Run "agentsurface inspect" first.`);
  }
  const routes: RouteRecord[] = JSON.parse(readFileSync(modelPath, "utf-8"));
  const routesByPath = new Map(routes.map((r) => [normalizeRoutePath(r.path), r]));

  const failures: ValidationFailure[] = [];
  const unchecked: UncheckedRecord[] = [];
  const generatedDir = configMarkdownDir(opts.repoRoot);
  const generatedFiles = generatedDir && existsSync(generatedDir) ? listMarkdownFiles(generatedDir) : [];

  const entitiesPath = join(opts.repoRoot, ".agentsurface", "model", "entities.json");
  const entities: EntityRecord[] = existsSync(entitiesPath) ? JSON.parse(readFileSync(entitiesPath, "utf-8")) : [];
  const products = entities.filter((entity) => entity.kind === "product");
  for (const product of products) {
    const destination = resolveCanonicalDestination(product, config, routes);
    if (!destination.valid) failures.push({ check: "catalog-destination", path: `entity:${product.id}`, message: destination.reason });
  }
  const catalogsPath = join(opts.repoRoot, ".agentsurface", "model", "catalogs.json");
  const catalogs = existsSync(catalogsPath) ? JSON.parse(readFileSync(catalogsPath, "utf-8")) as Array<{ id: string; searchMode: string }> : [];
  for (const catalog of catalogs) {
    if (catalog.searchMode === "read-api" && products.length === 0) {
      unchecked.push({ check: "catalog-destination", path: `catalog:${catalog.id}`, reason: "live item destinations require a source response" });
    }
  }

  // Route reachability is separate from content drift: all known, public, static page
  // routes are checked, including interactive routes that have no generated Markdown.
  const reachabilityRoutes = routes.filter((route) => route.contentType === "page" &&
    (route.classification === "public-static" || route.classification === "public-dynamic") &&
    route.dynamicSegments.length === 0);
  if (opts.serverBaseUrl) {
    for (const route of reachabilityRoutes) {
      const url = new URL(route.path, opts.serverBaseUrl).toString();
      try {
        const response = await fetch(url);
        if (!response.ok) {
          failures.push({ check: "route-reachability", path: route.path, message: `canonical route returned HTTP ${response.status}` });
        }
      } catch {
        unchecked.push({ check: "route-reachability", path: route.path, reason: "request could not be completed" });
      }
    }
  } else {
    unchecked.push({ check: "route-reachability", path: "*", reason: "live canonical-route reachability requires --server" });
  }

  // --- Route parity + ownership safety ---
  for (const file of generatedFiles) {
    const routePath = generatedFileToRoutePath(generatedDir, file);
    const route = routesByPath.get(normalizeRoutePath(routePath));

    if (!route) {
      failures.push({
        check: "route-parity",
        path: routePath,
        message: `generated file ${file} has no corresponding route in the current model — stale output from a removed/renamed route`,
      });
      continue;
    }
    if (route.classification !== "public-static" && route.classification !== "public-dynamic") {
      failures.push({
        check: "route-parity",
        path: routePath,
        message: `route is now classified "${route.classification}" but a generated public file still exists for it — regenerate to remove`,
      });
    }

    const content = readFileSync(file, "utf-8");
    if (!content.startsWith(OWNERSHIP_HEADER_PREFIX)) {
      failures.push({
        check: "ownership-safety",
        path: routePath,
        message: `${file} does not carry AgentSurface's ownership header — may have been hand-edited or is not actually AgentSurface-owned`,
      });
    }
  }

  // --- Discovery integrity: llms.txt links must resolve to real generated files ---
  const llmsTxtPath = join(opts.repoRoot, config.output.dir, "llms.txt");
  let checkedDiscoveryLinks = 0;
  if (existsSync(llmsTxtPath)) {
    const llmsTxt = readFileSync(llmsTxtPath, "utf-8");
    // llmstxt.org v2 link entries are "[name](url)", optionally followed by ": notes".
    // Only entries pointing at a .md path are discovery links to a generated alternate;
    // this must parse any spec-conformant file, including one AgentSurface did not
    // generate itself, not just AgentSurface's own previous output format. See §1.7.
    const mdRefs = [...llmsTxt.matchAll(/\[[^\]]*\]\(([^)\s]+\.md)\)/g)].map((m) => m[1]);
    for (const ref of mdRefs) {
      checkedDiscoveryLinks++;
      const abs = config.output.markdownDir
        ? resolve(opts.repoRoot, config.output.dir, "." + ref)
        : join(generatedDir, ref === "/index.md" ? "index.md" : ref.replace(/^\//, ""));
      if (!existsSync(abs)) {
        failures.push({
          check: "discovery-integrity",
          path: ref,
          message: `llms.txt references ${ref}, but ${abs} does not exist`,
        });
      }
    }
  } else {
    failures.push({ check: "discovery-integrity", path: `/${config.output.dir === "." ? "" : config.output.dir + "/"}llms.txt`, message: `${llmsTxtPath} does not exist` });
  }

  if (config.output.markdownDir) {
    const manifestPath = join(opts.repoRoot, config.output.dir, "agentsurface", "routes.json");
    if (!existsSync(manifestPath)) {
      failures.push({ check: "discovery-integrity", path: manifestPath, message: "public route manifest is missing" });
    } else {
      let manifest: { meta?: { generatedBy?: string }; routes?: Array<{ path?: string; title?: string; htmlUrl?: string; markdownUrl?: string | null; surfaceType?: string; sourceFiles?: string[]; requirements?: unknown[] }> };
      try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
      } catch {
        manifest = {};
        failures.push({ check: "discovery-integrity", path: manifestPath, message: "public route manifest is not valid JSON" });
      }
      if (manifest.meta?.generatedBy !== "AgentSurface" || !Array.isArray(manifest.routes)) {
        failures.push({ check: "ownership-safety", path: manifestPath, message: "public route manifest lacks AgentSurface ownership metadata or routes array" });
      } else {
        const intended = routes.filter((route) => route.contentType === "page" && route.classification === "public-static" && route.dynamicSegments.length === 0);
        const publicEntries = new Map(manifest.routes.filter((entry) => typeof entry.path === "string").map((entry) => [normalizeRoutePath(entry.path!), entry]));
        for (const route of intended) {
          const entry = publicEntries.get(normalizeRoutePath(route.path));
          if (!entry) {
            failures.push({ check: "route-parity", path: route.path, message: "public route is missing from the route manifest" });
            continue;
          }
          if (!entry.title || !entry.htmlUrl || !entry.surfaceType || !Array.isArray(entry.sourceFiles) || !Array.isArray(entry.requirements)) {
            failures.push({ check: "discovery-integrity", path: route.path, message: "route manifest entry is missing required metadata" });
          }
          for (const sourceFile of entry.sourceFiles ?? []) {
            if (!existsSync(join(opts.repoRoot, sourceFile))) failures.push({ check: "discovery-integrity", path: sourceFile, message: "manifest source file does not exist" });
          }
          if (entry.markdownUrl !== null && entry.markdownUrl !== undefined) {
            if (!entry.markdownUrl.startsWith("/") || entry.markdownUrl.includes("..")) {
              failures.push({ check: "discovery-integrity", path: entry.markdownUrl, message: "Markdown URL must be a local absolute path without traversal" });
            } else {
              const publicRoot = resolve(opts.repoRoot, config.output.dir);
              const target = resolve(publicRoot, "." + entry.markdownUrl);
              if (!target.startsWith(publicRoot) || !existsSync(target)) {
                failures.push({ check: "discovery-integrity", path: entry.markdownUrl, message: "route manifest Markdown target does not resolve to a local file" });
              }
            }
          }
          if (opts.serverBaseUrl && entry.markdownUrl === null) {
            let routeUrl: URL;
            try { routeUrl = new URL(entry.htmlUrl!, opts.serverBaseUrl); } catch { routeUrl = new URL(route.path, opts.serverBaseUrl); }
            const localUrl = new URL(routeUrl.pathname, opts.serverBaseUrl);
            checkedDiscoveryLinks++;
            try {
              const response = await fetch(localUrl);
              if (!response.ok) failures.push({ check: "discovery-integrity", path: route.path, message: "HTML-only route returned HTTP " + response.status });
            } catch (err) {
              unchecked.push({ check: "discovery-integrity", path: route.path, reason: "request could not be completed; URL and error details omitted" });
            }
          }
        }
        for (const entry of manifest.routes) {
          if (entry.path && !intended.some((route) => normalizeRoutePath(route.path) === normalizeRoutePath(entry.path!))) {
            failures.push({ check: "route-parity", path: entry.path, message: "manifest entry has no matching public route in the current model" });
          }
        }
      }
    }
  }

  // --- Drift / reachability: re-fetch live content and diff against what's on disk ---
  if (opts.serverBaseUrl) {
    for (const file of generatedFiles) {
      const routePath = generatedFileToRoutePath(generatedDir, file);
      const route = routesByPath.get(normalizeRoutePath(routePath));
      if (!route || !route.contentBoundaryTag) continue; // not a drift candidate

      const url = new URL(route.path, opts.serverBaseUrl).toString();
      try {
        const res = await fetch(url);
        if (!res.ok) {
          // A previously-generated route that now 404s/500s is exactly the state a
          // maintainer most needs to hear about — it must not pass silently. See §1.4.
          failures.push({
            check: "drift",
            path: routePath,
            message: `live route returned HTTP ${res.status} — generated content may be stale or the route may no longer exist`,
          });
          continue;
        }
        const html = await res.text();
        const fragment = extractContentBoundary(html, route.contentBoundaryTag);
        if (fragment === null) {
          failures.push({
            check: "drift",
            path: routePath,
            message: `rendered HTML no longer contains a well-formed <${route.contentBoundaryTag}> boundary — the content boundary vanished since generation`,
          });
          continue;
        }
        const freshMarkdown = htmlToMarkdown(fragment);

        const onDisk = readFileSync(file, "utf-8");
        const onDiskMarkdown = onDisk.slice(onDisk.indexOf("-->") + 3).trim();
        if (freshMarkdown.trim() !== onDiskMarkdown) {
          failures.push({
            check: "drift",
            path: routePath,
            message: `live rendered content no longer matches generated output — source changed since last "agentsurface generate"`,
          });
        }
      } catch (err) {
        // The server itself could not be reached for this route — genuinely unknown,
        // not a pass. Third state alongside pass/fail; see §1.4.
        unchecked.push({
          check: "drift",
          path: routePath,
          reason: "request could not be completed; URL and error details omitted",
        });
      }
    }
  } else if (opts.acknowledgeNoServer) {
    unchecked.push({
      check: "drift",
      path: "*",
      reason: "drift/reachability checking explicitly skipped (no --server, acknowledged)",
    });
  } else {
    // No --server and no explicit acknowledgement: validate must not report a clean,
    // meaningful-looking pass having checked nothing that matters most. See §1.5.
    failures.push({
      check: "drift",
      path: "*",
      message: `drift and reachability checking were skipped: no --server was provided. Pass ` +
        `--server <url> to check live content, or --no-drift-check to explicitly ` +
        `acknowledge running without it.`,
    });
  }

  // --- Review Protocol v1: severity, baseline, unknown queue ---
  const now = opts.now ?? new Date();
  const baselineLoad = loadBaseline(opts.repoRoot);
  const activeBaseline: BaselineEntry[] = [];
  const expiredBaseline: BaselineEntry[] = [];
  if (baselineLoad.malformed) {
    failures.push({ check: "baseline-config", path: "agentsurface.baseline.json", message: baselineLoad.malformed });
  }
  const expiredAuditRecords: ValidationRecord[] = [];
  // Collision guard: one baseline entry must match at most one failure.
  // A key matching multiple failures is NOT downgraded — that would be a
  // silent over-broadening of the baseline.
  const matchCount = new Map<string, number>();
  for (const f of failures) matchCount.set(`${f.check} ${f.path}`, (matchCount.get(`${f.check} ${f.path}`) ?? 0) + 1);
  const collidedKeys = new Set([...matchCount.entries()].filter(([, n]) => n > 1).map(([k]) => k));
  if (!baselineLoad.malformed && baselineLoad.entries.some((e) => collidedKeys.has(`${e.check} ${e.path}`))) {
    failures.push({ check: "baseline-config", path: "agentsurface.baseline.json", message: "a baseline entry matches multiple failures with the same check and path; refusing to downgrade any of them — add a more specific resolution" });
  }
  const matchedEntryKeys = new Set<string>();
  for (const failure of failures) {
    const originalSeverity = severityForCheck(failure.check);
    failure.severity = originalSeverity;
    failure.originalSeverity = originalSeverity;
    failure.suggestedFix = suggestedFixForCheck(failure.check);
    failure.ownerHint = ownerHintForCheck(failure.check);
    failure.explanation = { expected: "source, model and generated output agree", found: failure.message };
    const entry = baselineLoad.malformed ? undefined : findBaselineEntry(baselineLoad.entries, failure.check, failure.path);
    if (!entry || collidedKeys.has(`${failure.check} ${failure.path}`)) continue;
    matchedEntryKeys.add(`${entry.check} ${entry.path}`);
    if (isExpired(entry, now)) {
      if (!expiredBaseline.includes(entry)) expiredBaseline.push(entry);
      failure.baselined = false;
      failure.baseline = toBaselineRef(entry, true);
      // Original severity is restored (above). This info record is audit
      // only — not a second blocking failure. See REVIEW_PROTOCOL (d).
      expiredAuditRecords.push({
        check: "baseline-expired", path: failure.path, status: "fail", severity: "info",
        detail: `baseline for ${failure.check} ${failure.path} expired at ${entry.expiresAt} (owner: ${entry.owner}, reason: ${entry.reason})`,
        suggestedFix: suggestedFixForCheck("baseline-expired"), ownerHint: entry.owner,
        baseline: toBaselineRef(entry, true),
      });
    } else {
      if (!activeBaseline.includes(entry)) activeBaseline.push(entry);
      failure.baselined = true;
      failure.baseline = toBaselineRef(entry, false);
      if (failure.severity === "blocking") failure.severity = "warning";
    }
  }
  const orphanedBaseline = baselineLoad.malformed ? [] : baselineLoad.entries.filter((e) => !matchedEntryKeys.has(`${e.check} ${e.path}`));
  for (const entry of orphanedBaseline) {
    expiredAuditRecords.push({
      check: "baseline-orphaned", path: entry.path, status: "unchecked", severity: "info",
      detail: `baseline entry for ${entry.check} ${entry.path} matched no failure — the underlying issue may be fixed; remove or renew the entry (owner: ${entry.owner})`,
      suggestedFix: "Remove the orphaned baseline entry, or fix the matching if the failure path changed.", ownerHint: entry.owner,
      baseline: toBaselineRef(entry, isExpired(entry, now)),
    });
  }
  const severityCounts = {
    blocking: failures.filter((f) => f.severity === "blocking").length,
    warning: failures.filter((f) => f.severity === "warning").length,
    info: failures.filter((f) => f.severity === "info").length,
    baselined: failures.filter((f) => f.baselined).length,
  };
  const review: ReviewDecision = severityCounts.blocking > 0 ? "block"
    : severityCounts.warning > 0 || severityCounts.baselined > 0 || expiredBaseline.length > 0 ? "warn" : "pass";
  const records = [...toValidationRecords(failures, unchecked), ...expiredAuditRecords];

  return {
    failures, unchecked, records,
    checkedGeneratedFiles: generatedFiles.length, checkedDiscoveryLinks,
    unknownQueue: unchecked, baseline: { active: activeBaseline, expired: expiredBaseline, orphaned: orphanedBaseline },
    severityCounts, review,
  };
}

const VALIDATION_CHECKS = ["route-parity", "discovery-integrity", "ownership-safety", "drift", "route-reachability", "catalog-destination", "capability-truthfulness", "baseline-config"] as const;

function toValidationRecords(failures: ValidationFailure[], unchecked: UncheckedRecord[]): ValidationRecord[] {
  const records: ValidationRecord[] = [];
  for (const check of VALIDATION_CHECKS) {
    const checkFailures = failures.filter((failure) => failure.check === check);
    const checkUnchecked = unchecked.filter((record) => record.check === check);
    for (const failure of checkFailures) records.push({
      check, path: failure.path, status: "fail", detail: failure.message,
      severity: failure.severity, originalSeverity: failure.originalSeverity, suggestedFix: failure.suggestedFix, ownerHint: failure.ownerHint,
      baselined: failure.baselined, baseline: failure.baseline,
    });
    for (const record of checkUnchecked) records.push({ check, path: record.path, status: "unchecked", detail: "check could not be completed; error details omitted", severity: "info" });
    if (checkFailures.length === 0 && checkUnchecked.length === 0 && check === "capability-truthfulness") {
      records.push({ check, path: "*", status: "unchecked", detail: "capability truthfulness is not implemented; no pass is claimed", severity: "info" });
    } else if (checkFailures.length === 0 && checkUnchecked.length === 0 && check !== "baseline-config") {
      records.push({ check, path: "*", status: "pass", detail: "all applicable records passed", severity: "info" });
    }
  }
  return records;
}

export function writeValidationReport(repoRoot: string, result: ValidateResult): { path: string; conflict: boolean } {
  const dir = join(repoRoot, ".agentsurface");
  const path = join(dir, "validate-report.json");
  mkdirSync(dir, { recursive: true });
  const report = {
    version: "0.2",
    generatedAt: new Date().toISOString(),
    records: result.records,
    unknownQueue: result.unknownQueue,
    baseline: result.baseline,
    summary: {
      // v0.1 fields kept for backward compatibility
      pass: result.records.filter((record) => record.status === "pass").length,
      fail: result.records.filter((record) => record.status === "fail").length,
      unchecked: result.records.filter((record) => record.status === "unchecked").length,
      // Review Protocol v1 fields
      blocking: result.severityCounts.blocking,
      warning: result.severityCounts.warning,
      info: result.severityCounts.info,
      baselined: result.severityCounts.baselined,
      unknown: result.unknownQueue.length,
      review: result.review,
    },
  };
  writeFileSync(path, JSON.stringify(report, null, 2) + "\n", "utf-8");
  return { path, conflict: false };
}

function listMarkdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) {
      out.push(...listMarkdownFiles(abs));
    } else if (entry.endsWith(".md")) {
      out.push(abs);
    }
  }
  return out;
}

function generatedFileToRoutePath(generatedDir: string, file: string): string {
  const rel = file.slice(generatedDir.length).replace(/\\/g, "/").replace(/\.md$/, "");
  return rel === "/index" ? "/" : rel;
}

function normalizeRoutePath(path: string): string {
  return path === "/" ? "/" : "/" + path.replace(/^\/+|\/+$/g, "");
}

function configMarkdownDir(repoRoot: string): string {
  const config = loadConfig(repoRoot);
  return config.output.markdownDir ? join(repoRoot, config.output.markdownDir) : join(repoRoot, ".agentsurface", "generated", "pages");
}
