import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeConfig } from "../config.js";
import { writeModelMeta } from "../lib/modelVersion.js";
import { ownershipHeader } from "../lib/ownership.js";
import { DEFAULT_CONFIG } from "../types/config.js";
import type { CapabilityRecord, CanonicalSiteModel, RouteRecord } from "../types/model.js";
import { runGenerate } from "./generate.js";

/**
 * Regression tests for the Phase 0 correctness debt recorded in
 * docs/PLAN-v1-product.md §1. generate.ts had zero test coverage before this file, per
 * §1's own diagnosis of why these defects survived the v0.1 dogfood run.
 */
describe("runGenerate", () => {
  let repoRoot: string;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), "agentsurface-generate-test-"));
  });

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  function setUpConfig(overrides: Partial<typeof DEFAULT_CONFIG> = {}) {
    writeConfig(repoRoot, {
      ...DEFAULT_CONFIG,
      site: { name: "Test Site", hostnames: [] },
      ...overrides,
    });
  }

  function setUpModel(routes: RouteRecord[], capabilities: CapabilityRecord[] = []) {
    const modelDir = join(repoRoot, ".agentsurface", "model");
    mkdirSync(modelDir, { recursive: true });
    const model: CanonicalSiteModel = {
      version: "0.2",
      generatedAt: new Date().toISOString(),
      site: { name: "Test Site", framework: "next-app-router", frameworkConfidence: 1, rootDir: repoRoot, hostnames: [] },
      routes,
      entities: [],
      catalogs: [],
      capabilities,
      constraints: [],
      provenance: [],
      unknowns: [],
    };
    writeModelMeta(repoRoot, model);
    writeFileSync(join(modelDir, "routes.json"), JSON.stringify(routes, null, 2), "utf-8");
    writeFileSync(join(modelDir, "capabilities.json"), JSON.stringify(capabilities, null, 2), "utf-8");
  }

  function publicRoute(path: string, overrides: Partial<RouteRecord> = {}): RouteRecord {
    return {
      path,
      classification: "public-static",
      contentType: "page",
      sourceFiles: [`app${path === "/" ? "" : path}/page.tsx`],
      agentReadableAlternate: null,
      canonicalUrl: null,
      dynamicSegments: [],
      redirectsTo: null,
      contentBoundaryTag: "main",
      provenance: [],
      confidence: 1.0,
      ...overrides,
    };
  }

  function mockFetchOk(html: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(html, { status: 200 }))
    );
  }

  const PAGE_HTML = "<html><body><main><h1>About</h1><p>Hello.</p></main></body></html>";

  // --- §1.1: no hardcoded, site-specific claims ---

  it("does not emit a hardcoded /api/values claim when the model has no capabilities", async () => {
    setUpConfig();
    setUpModel([publicRoute("/about")]);
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    const llmsTxt = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(llmsTxt).not.toContain("/api/values");
    expect(llmsTxt).not.toContain("## Structured data");
  });

  // Fixture shape matches exactly what NextAppRouterAdapter.inspectCapabilities emits
  // (src/adapters/nextAppRouter.ts): `name` is the route path (a real URL), not a human
  // label; `backingImplementation` is a source *file path*, not a URL; `authRequired` is
  // derived from the first path segment. A fixture that diverges from this shape can
  // pass while the real adapter's output is broken — see the review that caught this.
  function apiCapability(overrides: Partial<CapabilityRecord> = {}): CapabilityRecord {
    return {
      name: "/api/values",
      description: "API route at /api/values",
      kind: "readable",
      backingImplementation: "app/api/values/route.ts",
      authRequired: false,
      sideEffects: false,
      constraints: [],
      provenance: [],
      confidence: 1.0,
      ...overrides,
    };
  }

  it("derives structured-data entries from real CapabilityRecords when present", async () => {
    setUpConfig();
    setUpModel([publicRoute("/about")], [apiCapability()]);
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    const llmsTxt = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(llmsTxt).toContain("/api/values");
  });

  it("links a capability by its route path (c.name), never by its source file path (c.backingImplementation)", async () => {
    setUpConfig();
    setUpModel([publicRoute("/about")], [apiCapability()]);
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    const llmsTxt = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(llmsTxt).toContain("[/api/values](/api/values)");
    expect(llmsTxt).not.toContain("app/api/values/route.ts");
  });

  it("does not publish an authRequired capability in the public llms.txt", async () => {
    setUpConfig();
    // Matches the real adapter's shape for a genuinely private endpoint, e.g.
    // app/api/admin/login/route.ts on the dogfood target: authRequired: true because
    // segments[0] === "admin".
    const adminLogin = apiCapability({
      name: "/api/admin/login",
      description: "API route at /api/admin/login",
      backingImplementation: "app/api/admin/login/route.ts",
      authRequired: true,
      constraints: ["requires admin session cookie (see lib/adminAuth)"],
    });
    setUpModel([publicRoute("/about")], [adminLogin]);
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    const llmsTxt = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(llmsTxt).not.toContain("/api/admin/login");
    expect(llmsTxt).not.toContain("## Structured data");
  });

  it("does not publish a side-effecting (mutating) capability, even a public one", async () => {
    setUpConfig();
    // Matches the real adapter's shape for a public, POST-only mutation endpoint on the
    // dogfood target, e.g. app/api/chat/route.ts: authRequired: false (not under /admin),
    // sideEffects: true (a POST handler exists). llms.txt is a discovery index for
    // agent-readable content, not an invitation to call an endpoint; a mutating API must
    // not appear here regardless of auth, per OPERATE.md's readable/operable separation.
    const chatEndpoint = apiCapability({
      name: "/api/chat",
      description: "API route at /api/chat",
      backingImplementation: "app/api/chat/route.ts",
      authRequired: false,
      sideEffects: true,
    });
    setUpModel([publicRoute("/about")], [chatEndpoint]);
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    const llmsTxt = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(llmsTxt).not.toContain("/api/chat");
    expect(llmsTxt).not.toContain("## Structured data");
  });

  it("uses the 'Structured data' heading, not 'Capabilities', for the readable-only projection", async () => {
    setUpConfig();
    setUpModel([publicRoute("/about")], [apiCapability()]);
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    const llmsTxt = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(llmsTxt).toContain("## Structured data");
    expect(llmsTxt).not.toContain("## Capabilities");
  });

  // --- §1.2: llms.txt honours ownership ---

  it("refuses to overwrite a pre-existing, non-AgentSurface-owned llms.txt", async () => {
    setUpConfig();
    setUpModel([publicRoute("/about")]);
    mockFetchOk(PAGE_HTML);

    const publicDir = join(repoRoot, "public");
    mkdirSync(publicDir, { recursive: true });
    const handAuthored = "# My hand-written llms.txt\n\nDo not touch.\n";
    writeFileSync(join(publicDir, "llms.txt"), handAuthored, "utf-8");

    const result = await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(result.llmsTxt).toEqual({ written: false, conflict: true });
    expect(readFileSync(join(publicDir, "llms.txt"), "utf-8")).toBe(handAuthored);
  });

  // --- §1.3: config.output.dir is honoured ---

  it("writes llms.txt under config.output.dir instead of a hardcoded public/", async () => {
    setUpConfig({ output: { dir: "static" } });
    setUpModel([publicRoute("/about")]);
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(existsSync(join(repoRoot, "static", "llms.txt"))).toBe(true);
    expect(existsSync(join(repoRoot, "public", "llms.txt"))).toBe(false);
  });

  // --- §1.6: infra-missing is fatal; modeled skips are not ---

  it("exits with an error when the server cannot be reached for any candidate route", async () => {
    setUpConfig();
    setUpModel([publicRoute("/about")]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      })
    );

    await expect(runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" })).rejects.toThrow(/could not be reached/i);
  });

  it("does not throw when every route is legitimately skipped for a modeled reason", async () => {
    setUpConfig();
    setUpModel([publicRoute("/products/[slug]", { dynamicSegments: ["slug"], contentBoundaryTag: null })]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("should not be called");
      })
    );

    const result = await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });
    expect(result.generated).toEqual([]);
    expect(result.skipped[0].fatal).toBe(false);
  });

  // --- §1.7: spec-conformant llms.txt ---

  it("emits llmstxt.org v2 format, not AgentSurface's own invented 'Markdown:' suffix", async () => {
    setUpConfig();
    setUpModel([publicRoute("/about")]);
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    const llmsTxt = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(llmsTxt).not.toContain("Markdown:");
    expect(llmsTxt).toMatch(/^# Test Site\n\n> /);
    expect(llmsTxt).toContain("- [about](/about)");
    expect(llmsTxt).not.toContain("/about.md"); // internal Markdown is not deployed
  });

  it("regenerates a legacy owned llms.txt while keeping the H1 first", async () => {
    setUpConfig();
    setUpModel([publicRoute("/about")]);
    mockFetchOk(PAGE_HTML);
    mkdirSync(join(repoRoot, "public"), { recursive: true });
    writeFileSync(join(repoRoot, "public", "llms.txt"), ownershipHeader("old model") + "# Old\n");

    const result = await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });
    const llmsTxt = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(result.llmsTxt).toEqual({ written: true, conflict: false });
    expect(llmsTxt).toMatch(/^# Test Site\n\n> /);
    expect(llmsTxt).toContain("Generated by AgentSurface.");
    expect((await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" })).llmsTxt).toEqual({ written: true, conflict: false });
  });

  // --- §1.8: model version is checked before use ---

  it("refuses to run against a model with no version metadata", async () => {
    setUpConfig();
    const modelDir = join(repoRoot, ".agentsurface", "model");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "routes.json"), JSON.stringify([publicRoute("/about")]), "utf-8");
    // Deliberately no meta.json written.

    await expect(runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" })).rejects.toThrow(/agentsurface inspect/i);
  });

  it("writes public Markdown and a route manifest, while listing HTML-only routes without a mirror", async () => {
    setUpConfig({ output: { dir: "public", markdownDir: "public/agentsurface/pages" } });
    const staticRoute = publicRoute("/about/", { sourceFiles: ["public/about/index.html"], surfaceType: "static-content" });
    const gatedRoute = publicRoute("/private/", { sourceFiles: ["public/private/index.html"], surfaceType: "human-gated", contentBoundaryTag: null });
    const interactiveRoute = publicRoute("/demo", { sourceFiles: ["src/App.tsx"], surfaceType: "interactive", contentBoundaryTag: null });
    setUpModel([staticRoute, gatedRoute, interactiveRoute]);
    mkdirSync(join(repoRoot, "public", "about"), { recursive: true });
    writeFileSync(join(repoRoot, "public", "about", "index.html"), "<title>About Boardy</title>", "utf-8");
    mockFetchOk("<html><body><main><h1>About Boardy</h1></main></body></html>");

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(readFileSync(join(repoRoot, "public", "agentsurface", "pages", "about.md"), "utf-8")).toContain("About Boardy");
    const manifest = JSON.parse(readFileSync(join(repoRoot, "public", "agentsurface", "routes.json"), "utf-8"));
    expect(manifest.meta.generatedBy).toBe("AgentSurface");
    expect(manifest.routes).toHaveLength(3);
    expect(manifest.routes.find((r: { path: string }) => r.path === "/about/")).toMatchObject({ title: "About Boardy", markdownUrl: "/agentsurface/pages/about.md", surfaceType: "static-content" });
    expect(manifest.routes.find((r: { path: string }) => r.path === "/private/")).toMatchObject({ markdownUrl: null, surfaceType: "human-gated" });
    expect(manifest.routes.find((r: { path: string }) => r.path === "/demo")).toMatchObject({ markdownUrl: null, surfaceType: "interactive" });
    const llms = readFileSync(join(repoRoot, "public", "llms.txt"), "utf-8");
    expect(llms).toContain("/agentsurface/pages/about.md");
    expect(llms).toContain("[private/](/private/)");
  });

  it("does not overwrite a human-owned public route manifest", async () => {
    setUpConfig({ output: { dir: "public", markdownDir: "public/agentsurface/pages" } });
    setUpModel([publicRoute("/about", { surfaceType: "static-content" })]);
    const manifestPath = join(repoRoot, "public", "agentsurface", "routes.json");
    mkdirSync(join(repoRoot, "public", "agentsurface"), { recursive: true });
    writeFileSync(manifestPath, "{\"owner\":\"human\"}\n", "utf-8");
    mockFetchOk(PAGE_HTML);

    await runGenerate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(readFileSync(manifestPath, "utf-8")).toBe("{\"owner\":\"human\"}\n");
  });
});
