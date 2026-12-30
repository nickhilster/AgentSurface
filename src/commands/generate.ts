import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { loadConfig } from "../config.js";
import { extractContentBoundary, htmlToMarkdown } from "../lib/htmlToMarkdown.js";
import { assertModelVersion } from "../lib/modelVersion.js";
import { ownershipHeader, writeOwned } from "../lib/ownership.js";
import type { CapabilityRecord, RouteRecord } from "../types/model.js";

export interface GenerateOptions {
  repoRoot: string;
  /** Base URL of a running instance of the target site, used to fetch real rendered HTML. */
  serverBaseUrl: string;
}

export interface GenerateSkip {
  path: string;
  reason: string;
  /**
   * True when the route was skipped because generation infrastructure was missing
   * (the server could not be reached at all), as opposed to a legitimate modeled reason
   * (dynamic route, non-public classification, no content boundary). Callers use this to
   * distinguish "nothing to generate" from "generation was attempted and failed".
   */
  fatal: boolean;
}

export interface GenerateResult {
  generated: string[];
  skipped: GenerateSkip[];
  llmsTxt: { written: boolean; conflict: boolean };
  routesManifest: { written: boolean; conflict: boolean };
}

export interface ProjectedArtifact {
  path: string;
  content: string;
}

export async function runGenerate(opts: GenerateOptions): Promise<GenerateResult> {
  const config = loadConfig(opts.repoRoot);
  assertModelVersion(opts.repoRoot);

  const modelPath = join(opts.repoRoot, ".agentsurface", "model", "routes.json");
  if (!existsSync(modelPath)) {
    throw new Error(`No model found at ${modelPath}. Run "agentsurface inspect" first.`);
  }
  const routes: RouteRecord[] = JSON.parse(readFileSync(modelPath, "utf-8"));

  const capabilitiesPath = join(opts.repoRoot, ".agentsurface", "model", "capabilities.json");
  const capabilities: CapabilityRecord[] = existsSync(capabilitiesPath)
    ? JSON.parse(readFileSync(capabilitiesPath, "utf-8"))
    : [];

  const generatedDir = config.output.markdownDir
    ? join(opts.repoRoot, config.output.markdownDir)
    : join(opts.repoRoot, ".agentsurface", "generated", "pages");
  mkdirSync(generatedDir, { recursive: true });

  const result: GenerateResult = { generated: [], skipped: [], llmsTxt: { written: false, conflict: false }, routesManifest: { written: false, conflict: false } };

  for (const route of routes) {
    if (route.contentType !== "page") {
      continue; // redirects and unknown content types are never mirrored
    }
    if (route.surfaceType === "human-gated") {
      result.skipped.push({ path: route.path, reason: "human-gated route; page body is excluded from public Markdown", fatal: false });
      continue;
    }
    if (route.classification !== "public-static" && route.classification !== "public-dynamic") {
      result.skipped.push({ path: route.path, reason: `classification "${route.classification}" is not public; excluded by default`, fatal: false });
      continue;
    }
    if (route.dynamicSegments.length > 0) {
      result.skipped.push({ path: route.path, reason: "dynamic route; content-source extraction not implemented in this slice", fatal: false });
      continue;
    }
    if (!route.contentBoundaryTag) {
      result.skipped.push({ path: route.path, reason: "no deterministic content boundary found in source; refusing to guess", fatal: false });
      continue;
    }

    const url = new URL(route.path, opts.serverBaseUrl).toString();
    let html: string;
    try {
      const res = await fetch(url);
      if (!res.ok) {
        result.skipped.push({ path: route.path, reason: `fetch returned HTTP ${res.status}`, fatal: false });
        continue;
      }
      html = await res.text();
    } catch (err) {
      // The server itself could not be reached at all — this is not a per-route content
      // problem, it's missing generation infrastructure (see §1.6).
      result.skipped.push({ path: route.path, reason: `fetch failed: ${err instanceof Error ? err.message : String(err)}`, fatal: true });
      continue;
    }

    const artifact = projectPageArtifact(opts.repoRoot, config, route, html);
    if (!artifact) {
      result.skipped.push({ path: route.path, reason: `rendered HTML did not contain a well-formed <${route.contentBoundaryTag}> boundary`, fatal: false });
      continue;
    }

    const writeResult = writeOwned(artifact.path, artifact.content, config.ownership.overwriteHumanOwned);
    if (writeResult.conflict) {
      result.skipped.push({ path: route.path, reason: `${artifact.path} exists and is not AgentSurface-owned; refusing to overwrite`, fatal: false });
      continue;
    }

    result.generated.push(route.path);
  }

  if (result.generated.length === 0 && result.skipped.some((s) => s.fatal)) {
    throw new Error(
      `generate produced no output because the target server at "${opts.serverBaseUrl}" could ` +
        `not be reached for any candidate route. Start the site and pass --server <url>, or ` +
        `check the URL is correct.`
    );
  }

  const llmsArtifact = projectLlmsTxt(opts.repoRoot, config, routes, capabilities, new Set(result.generated));
  result.llmsTxt = writeOwned(llmsArtifact.path, llmsArtifact.content, config.ownership.overwriteHumanOwned);
  if (config.output.markdownDir) {
    const manifestArtifact = projectPublicRoutesManifest(opts.repoRoot, config, routes, new Set(result.generated));
    result.routesManifest = writeOwned(manifestArtifact.path, manifestArtifact.content, config.ownership.overwriteHumanOwned);
  }

  return result;
}

export function routePathToGeneratedFile(generatedDir: string, routePath: string): string {
  const trimmed = routePath.replace(/\/+$/, "") || "/";
  const clean = trimmed === "/" ? "/index" : trimmed;
  return join(generatedDir, clean + ".md");
}

export function projectPageArtifact(
  repoRoot: string,
  config: ReturnType<typeof loadConfig>,
  route: RouteRecord,
  html: string
): ProjectedArtifact | null {
  if (!route.contentBoundaryTag) return null;
  const fragment = extractContentBoundary(html, route.contentBoundaryTag);
  if (fragment === null) return null;
  const generatedDir = config.output.markdownDir
    ? join(repoRoot, config.output.markdownDir)
    : join(repoRoot, ".agentsurface", "generated", "pages");
  return {
    path: routePathToGeneratedFile(generatedDir, route.path),
    content: ownershipHeader(".agentsurface/model/routes.json") + htmlToMarkdown(fragment) + "\n",
  };
}

function routePathToMarkdownUrl(repoRoot: string, config: ReturnType<typeof loadConfig>, routePath: string): string {
  if (!config.output.markdownDir) return (routePath === "/" ? "/index" : routePath.replace(/\/+$/, "")) + ".md";
  const file = routePathToGeneratedFile(join(repoRoot, config.output.markdownDir), routePath);
  const publicRoot = resolve(repoRoot, config.output.dir);
  return "/" + relative(publicRoot, file).split("\\").join("/");
}

export function projectPublicRoutesManifest(
  repoRoot: string,
  config: ReturnType<typeof loadConfig>,
  routes: RouteRecord[],
  generated: Set<string>
): ProjectedArtifact {
  const eligible = routes.filter((route) => route.contentType === "page" && route.classification === "public-static" && route.dynamicSegments.length === 0);
  const baseHost = config.site.hostnames[0];
  const projected = eligible.map((route) => {
    const surfaceType = route.surfaceType ?? (route.contentBoundaryTag ? "static-content" : "interactive");
    const markdownUrl = generated.has(route.path) ? routePathToMarkdownUrl(repoRoot, config, route.path) : null;
    const htmlUrl = baseHost ? "https://" + baseHost + route.path : route.path;
    return {
      path: route.path,
      title: readRouteTitle(repoRoot, route.sourceFiles) ?? (route.path === "/" ? "Home" : route.path),
      htmlUrl,
      markdownUrl,
      surfaceType,
      sourceFiles: route.sourceFiles,
      requirements: route.accessRequirements ?? [],
    };
  });
  const path = join(repoRoot, config.output.dir, "agentsurface", "routes.json");
  const content = JSON.stringify({ meta: { generatedBy: "AgentSurface", sourceModel: ".agentsurface/model/routes.json" }, routes: projected }, null, 2) + "\n";
  return { path, content };
}

function readRouteTitle(repoRoot: string, sourceFiles: string[]): string | null {
  for (const source of sourceFiles) {
    const abs = join(repoRoot, source);
    if (!existsSync(abs)) continue;
    const sourceText = readFileSync(abs, "utf-8");
    const match = sourceText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (match) return match[1].replace(/\s+/g, " ").trim().replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  }
  return null;
}

export function projectLlmsTxt(
  repoRoot: string,
  config: ReturnType<typeof loadConfig>,
  routes: RouteRecord[],
  capabilities: CapabilityRecord[],
  generated: Set<string>
): ProjectedArtifact {
  const siteName = config.site.name.trim();
  if (!siteName || /[\r\n]/.test(siteName)) throw new Error("site.name must be a non-empty single line to generate a valid llms.txt title.");
  const publicPages = routes.filter(
    (r) => r.contentType === "page" && r.classification === "public-static" && r.dynamicSegments.length === 0
  );

  // llmstxt.org v2: the only required element is an H1 with the site/project name.
  // Everything else is optional. File-list entries are "[name](url)", optionally
  // followed by ": notes". No project-specific format is invented here.
  const lines: string[] = [];
  lines.push(`# ${siteName}`);
  lines.push("");
  lines.push(`> Public pages and verified structured data for ${siteName}.`);
  lines.push("");
  // The llms.txt format requires the H1 first. Keep ownership metadata after the
  // summary so regeneration still respects human-authored files.
  lines.push(ownershipHeader(".agentsurface/model/routes.json").trimEnd());
  lines.push("");
  lines.push("## Pages");
  lines.push("");
  for (const r of publicPages) {
    const label = r.path === "/" ? "Home" : r.path.replace(/^\//, "");
    // Without a public Markdown directory, generated pages are internal artifacts.
    const hasAlternate = !!config.output.markdownDir && generated.has(r.path);
    const target = hasAlternate ? routePathToMarkdownUrl(repoRoot, config, r.path) : r.path;
    const note = r.surfaceType === "human-gated" ? ": Human-gated page; no Markdown mirror." : r.surfaceType === "interactive" ? ": Interactive page; see HTML." : "";
    lines.push(`- [${label}](${target})${note}`);
  }

  // Only list capabilities that are:
  //   (a) backed by a real, source-derived implementation — never a literal route/URL
  //       invented for one specific site;
  //   (b) not auth-gated — authRequired capabilities are private-by-classification, and
  //       publishing them would leak their existence, against docs/SPEC.md's "Generated
  //       discovery must not expose otherwise undiscoverable private resources";
  //   (c) not side-effecting — llms.txt is a discovery index for agent-readable content,
  //       never an invitation to call an endpoint. A mutating (sideEffects: true) API,
  //       even a public one, is agent-operable territory, and OPERATE.md requires
  //       readable and operable to stay separate. A public GET-only endpoint may still
  //       read as "callable" to an agent; kind === "readable" alone does not distinguish
  //       that, hence the separate sideEffects check. See docs/SPEC.md's discovery
  //       section for the recorded decision and rationale.
  // Every one of these checks exists because a prior version of this function shipped
  // without it and leaked or mis-published something real on the dogfood target — see
  // docs/dogfood-reports/2026-09-18-teambotics-website-phase0-rerun.md. Do not add a new
  // field to the projection below without adding the corresponding check here first.
  const listable = capabilities.filter(
    (c) => c.backingImplementation !== null && !c.authRequired && c.kind === "readable" && !c.sideEffects
  );
  if (listable.length > 0) {
    lines.push("");
    // Not "## Capabilities": that heading reads as an invitation to call something.
    // This is a discovery index of structured data, not an action menu — see the v0.1
    // heading this restores, and docs/SPEC.md's discovery section.
    lines.push("## Structured data");
    lines.push("");
    for (const c of listable) {
      // Link by c.name (the route path, a real URL) — c.backingImplementation is
      // provenance (a source file path in the repo), never a link target.
      lines.push(`- [${c.name}](${c.name}): ${c.description}`);
    }
  }
  lines.push("");

  const outPath = join(repoRoot, config.output.dir, "llms.txt");
  const content = lines.join("\n") + "\n";
  return { path: outPath, content };
}
