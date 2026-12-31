import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type { DetectionResult, FrameworkAdapter, RepoContext, RouteRecord } from "../types/model.js";

const ASTRO_CONFIGS = ["astro.config.mjs", "astro.config.mts", "astro.config.js", "astro.config.ts", "astro.config.cjs"];
const PAGE_EXTENSIONS = [".astro", ".md", ".mdx"];

/** Discovers source-backed Astro page routes; dynamic parameters remain unresolved. */
export class AstroAdapter implements FrameworkAdapter {
  readonly name = "astro";

  async detect(repo: RepoContext): Promise<DetectionResult> {
    const config = ASTRO_CONFIGS.find((file) => existsSync(join(repo.rootDir, file)));
    let hasDependency = false;
    try {
      const pkg = JSON.parse(readFileSync(join(repo.rootDir, "package.json"), "utf-8"));
      hasDependency = Boolean(pkg.dependencies?.astro || pkg.devDependencies?.astro || pkg.peerDependencies?.astro);
    } catch { /* package metadata may be absent */ }
    const evidence = [config, hasDependency ? "package.json" : null].filter((value): value is string => value !== null);
    if (config && hasDependency) return { framework: this.name, confidence: 1, evidence };
    if (config || hasDependency) return { framework: this.name, confidence: 0.5, evidence };
    return { framework: "unknown", confidence: 0, evidence: [] };
  }

  async inspectRoutes(repo: RepoContext): Promise<RouteRecord[]> {
    const pagesDir = join(repo.rootDir, "src", "pages");
    if (!existsSync(pagesDir)) return [];
    const excluded = new Set(repo.excludeDirs?.map((dir) => resolve(dir)) ?? []);
    const routes: RouteRecord[] = [];

    const visit = (dir: string) => {
      if (excluded.has(resolve(dir))) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const absolute = join(dir, entry.name);
        if (entry.isDirectory()) { visit(absolute); continue; }
        if (!entry.isFile()) continue;
        const extension = extname(entry.name).toLowerCase();
        if (!PAGE_EXTENSIONS.includes(extension)) continue; // Astro endpoints are not HTML pages.
        const relPage = relative(pagesDir, absolute).split(sep).join("/");
        const withoutExtension = relPage.slice(0, -extension.length);
        if (["404", "500"].includes(withoutExtension)) continue;
        const path = routePath(withoutExtension);
        const dynamicSegments = [...path.matchAll(/\[\.{3}([^\]]+)\]|\[([^\]]+)\]/g)].map((match) => match[1] ?? match[2]);
        const sourceFile = relative(repo.rootDir, absolute).split(sep).join("/");
        const source = readFileSync(absolute, "utf-8");
        const boundary = extension === ".astro" ? findBoundary(absolute, source) : null;
        const noindex = /<meta\s+[^>]*name=['"]robots['"][^>]*content=['"][^'"]*noindex/i.test(source);
        const classification = dynamicSegments.length > 0 || noindex ? "unknown" : "public-static";
        routes.push({
          path,
          classification,
          contentType: "page",
          sourceFiles: [sourceFile],
          agentReadableAlternate: null,
          canonicalUrl: null,
          dynamicSegments,
          redirectsTo: null,
          contentBoundaryTag: noindex ? null : boundary,
          provenance: [{ subject: `route:${path}`, claim: dynamicSegments.length ? "dynamic-route-template; concrete paths unverified" : noindex ? "noindex-unclassified" : "route-exists", source: sourceFile, method: "framework-route-parser", confidence: 1 }],
          confidence: dynamicSegments.length || noindex ? 0.5 : 1,
          surfaceType: boundary ? "static-content" : "interactive",
        });
      }
    };

    visit(pagesDir);
    return routes.sort((a, b) => a.path.localeCompare(b.path));
  }
}

function routePath(filePath: string): string {
  const segments = filePath.split("/");
  if (segments.at(-1) === "index") segments.pop();
  return segments.length ? `/${segments.join("/")}` : "/";
}

function findBoundary(pageFile: string, source: string): string | null {
  if (/<main(?:\s|>)/i.test(source)) return "main";
  // Follow only literal relative Astro imports. A dynamic layout choice remains unknown.
  for (const match of source.matchAll(/import\s+\w+\s+from\s+['"](\.{1,2}\/[^'"]+\.astro)['"]/g)) {
    const imported = resolve(dirname(pageFile), match[1]);
    if (existsSync(imported) && statSync(imported).isFile() && /<main(?:\s|>)/i.test(readFileSync(imported, "utf-8"))) return "main";
  }
  return null;
}
