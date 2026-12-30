import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { loadConfig } from "../config.js";
import { extractContentBoundary, htmlToMarkdown } from "../lib/htmlToMarkdown.js";
import { assertModelVersion } from "../lib/modelVersion.js";
import { OWNERSHIP_HEADER_PREFIX } from "../lib/ownership.js";
import { resolveCanonicalDestination } from "../lib/destinations.js";
import type { EntityRecord, RouteRecord } from "../types/model.js";
import type { ValidationRecord } from "../types/validation.js";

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
}

export interface ValidationFailure {
  check: "route-parity" | "discovery-integrity" | "ownership-safety" | "drift" | "route-reachability" | "catalog-destination" | "capability-truthfulness";
  path: string;
  message: string;
}

/** A check that could not be completed — distinct from both pass and fail. See §1.4. */
export interface UncheckedRecord {
  check: string;
  path: string;
  reason: string;
}

export interface ValidateResult {
  failures: ValidationFailure[];
  unchecked: UncheckedRecord[];
  records: ValidationRecord[];
  checkedGeneratedFiles: number;
  checkedDiscoveryLinks: number;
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

  // --- Discovery integrity: validate the published index, not just a local file ---
  const llmsTxtPath = join(opts.repoRoot, config.output.dir, "llms.txt");
  let checkedDiscoveryLinks = 0;
  if (existsSync(llmsTxtPath)) {
    const llmsTxt = readFileSync(llmsTxtPath, "utf-8");
    const indexPath = "/llms.txt";
    if (!isLlmsTxtFormat(llmsTxt)) {
      failures.push({ check: "discovery-integrity", path: indexPath, message: "llms.txt must begin with a non-empty H1 project or site title" });
    }
    const baseLine = llmsTxt.match(/^Base URL: (\S+)\s*$/m)?.[1];
    let linkBase: URL;
    try { linkBase = new URL(baseLine ?? "https://agentsurface.local/llms.txt"); }
    catch {
      failures.push({ check: "discovery-integrity", path: indexPath, message: "llms.txt Base URL is invalid" });
      linkBase = new URL("https://agentsurface.local/llms.txt");
    }
    const publicRoot = resolve(opts.repoRoot, config.output.dir);
    for (const ref of llmsTxt.matchAll(/^\s*-\s+\[[^\]]+\]\(([^)\s]+)\)/gm)) {
      const target = ref[1];
      let url: URL;
      try { url = new URL(target, linkBase); }
      catch {
        failures.push({ check: "discovery-integrity", path: target, message: "llms.txt link is not a valid URL" });
        continue;
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        failures.push({ check: "discovery-integrity", path: target, message: "llms.txt link must use HTTP(S)" });
        continue;
      }
      const local = (target.startsWith("/") && !target.startsWith("//")) ||
        (!/^[a-z][a-z\d+.-]*:/i.test(target) && !target.startsWith("//") && linkBase.hostname === "agentsurface.local") ||
        config.site.hostnames.includes(url.hostname);
      if (!local) continue;
      let path: string;
      try { path = decodeURIComponent(url.pathname); }
      catch {
        failures.push({ check: "discovery-integrity", path: target, message: "llms.txt link has invalid URL encoding" });
        continue;
      }
      if (path.toLowerCase().endsWith(".md")) {
        const abs = resolve(publicRoot, "." + path);
        const rel = relative(publicRoot, abs);
        checkedDiscoveryLinks++;
        if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(abs)) {
          failures.push({ check: "discovery-integrity", path: target, message: "llms.txt Markdown link is not a publicly served file" });
        }
      } else if (opts.serverBaseUrl) {
        checkedDiscoveryLinks++;
      }
      if (opts.serverBaseUrl) {
        try {
          const response = await fetch(new URL(url.pathname + url.search, opts.serverBaseUrl));
          if (!response.ok) failures.push({ check: "discovery-integrity", path: target, message: `llms.txt link returned HTTP ${response.status}` });
          else if (path.toLowerCase().endsWith(".md") && response.headers.get("content-type")?.includes("text/html")) {
            failures.push({ check: "discovery-integrity", path: target, message: "llms.txt Markdown link was served as HTML" });
          }
        } catch {
          unchecked.push({ check: "discovery-integrity", path: target, reason: "request could not be completed; URL and error details omitted" });
        }
      }
    }
  } else {
    failures.push({ check: "discovery-integrity", path: "/llms.txt", message: `${llmsTxtPath} does not exist` });
  }
  if (opts.serverBaseUrl) {
    try {
      const response = await fetch(new URL("/llms.txt", opts.serverBaseUrl));
      if (!response.ok) {
        failures.push({ check: "discovery-integrity", path: "/llms.txt", message: `published llms.txt returned HTTP ${response.status}` });
      } else {
        const published = await response.text();
        if (!isLlmsTxtFormat(published)) {
          failures.push({ check: "discovery-integrity", path: "/llms.txt", message: "published /llms.txt does not begin with a non-empty H1 title" });
        } else if (existsSync(llmsTxtPath) && published.replace(/\r\n/g, "\n") !== readFileSync(llmsTxtPath, "utf-8").replace(/\r\n/g, "\n")) {
          failures.push({ check: "discovery-integrity", path: "/llms.txt", message: "published /llms.txt differs from the local index" });
        }
      }
    } catch {
      unchecked.push({ check: "discovery-integrity", path: "/llms.txt", reason: "request could not be completed; URL and error details omitted" });
    }
  } else {
    unchecked.push({ check: "discovery-integrity", path: "/llms.txt", reason: "published /llms.txt requires --server" });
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

  return { failures, unchecked, records: toValidationRecords(failures, unchecked), checkedGeneratedFiles: generatedFiles.length, checkedDiscoveryLinks };
}

function isLlmsTxtFormat(content: string): boolean {
  return /^\uFEFF?# [^\r\n\s][^\r\n]*\r?\n?/.test(content);
}

const VALIDATION_CHECKS = ["route-parity", "discovery-integrity", "ownership-safety", "drift", "route-reachability", "catalog-destination", "capability-truthfulness"] as const;

function toValidationRecords(failures: ValidationFailure[], unchecked: UncheckedRecord[]): ValidationRecord[] {
  const records: ValidationRecord[] = [];
  for (const check of VALIDATION_CHECKS) {
    const checkFailures = failures.filter((failure) => failure.check === check);
    const checkUnchecked = unchecked.filter((record) => record.check === check);
    for (const failure of checkFailures) records.push({ check, path: failure.path, status: "fail", detail: failure.message });
    for (const record of checkUnchecked) records.push({ check, path: record.path, status: "unchecked", detail: "check could not be completed; error details omitted" });
    if (checkFailures.length === 0 && checkUnchecked.length === 0 && check === "capability-truthfulness") {
      records.push({ check, path: "*", status: "unchecked", detail: "capability truthfulness is not implemented; no pass is claimed" });
    } else if (checkFailures.length === 0 && checkUnchecked.length === 0) {
      records.push({ check, path: "*", status: "pass", detail: "all applicable records passed" });
    }
  }
  return records;
}

export function writeValidationReport(repoRoot: string, result: ValidateResult): { path: string; conflict: boolean } {
  const dir = join(repoRoot, ".agentsurface");
  const path = join(dir, "validate-report.json");
  mkdirSync(dir, { recursive: true });
  const report = {
    version: "0.1",
    generatedAt: new Date().toISOString(),
    records: result.records,
    summary: {
      pass: result.records.filter((record) => record.status === "pass").length,
      fail: result.records.filter((record) => record.status === "fail").length,
      unchecked: result.records.filter((record) => record.status === "unchecked").length,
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
