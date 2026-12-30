import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeConfig } from "../config.js";
import { writeModelMeta } from "../lib/modelVersion.js";
import { ownershipHeader } from "../lib/ownership.js";
import { DEFAULT_CONFIG } from "../types/config.js";
import type { CanonicalSiteModel, RouteRecord } from "../types/model.js";
import { runValidate, writeValidationReport } from "./validate.js";

/**
 * Regression tests for the Phase 0 correctness debt recorded in
 * docs/PLAN-v1-product.md §1. validate.ts had zero test coverage before this file.
 */
describe("runValidate", () => {
  let repoRoot: string;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), "agentsurface-validate-test-"));
  });

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  function setUpConfig() {
    writeConfig(repoRoot, { ...DEFAULT_CONFIG, site: { name: "Test Site", hostnames: [] } });
  }

  const aboutRoute: RouteRecord = {
    path: "/about",
    classification: "public-static",
    contentType: "page",
    sourceFiles: ["app/about/page.tsx"],
    agentReadableAlternate: null,
    canonicalUrl: null,
    dynamicSegments: [],
    redirectsTo: null,
    contentBoundaryTag: "main",
    provenance: [],
    confidence: 1.0,
  };

  function setUpModel(routes: RouteRecord[]) {
    const modelDir = join(repoRoot, ".agentsurface", "model");
    mkdirSync(modelDir, { recursive: true });
    const model: CanonicalSiteModel = {
      version: "0.2",
      generatedAt: new Date().toISOString(),
      site: { name: "Test Site", framework: "next-app-router", frameworkConfidence: 1, rootDir: repoRoot, hostnames: [] },
      routes,
      entities: [],
      catalogs: [],
      capabilities: [],
      constraints: [],
      provenance: [],
      unknowns: [],
    };
    writeModelMeta(repoRoot, model);
    writeFileSync(join(modelDir, "routes.json"), JSON.stringify(routes, null, 2), "utf-8");
    writeFileSync(join(modelDir, "capabilities.json"), "[]", "utf-8");
  }

  function setUpGeneratedPage(routePath: string, markdownBody: string) {
    const generatedDir = join(repoRoot, ".agentsurface", "generated", "pages");
    mkdirSync(generatedDir, { recursive: true });
    const file = join(generatedDir, (routePath === "/" ? "/index" : routePath) + ".md");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, ownershipHeader(".agentsurface/model/routes.json") + markdownBody + "\n", "utf-8");
  }

  function setUpLlmsTxt(content: string) {
    const publicDir = join(repoRoot, "public");
    mkdirSync(publicDir, { recursive: true });
    writeFileSync(join(publicDir, "llms.txt"), content, "utf-8");
  }

  const MATCHING_HTML = "<html><body><main><h1>About</h1></main></body></html>";
  const MATCHING_MARKDOWN = "# About";

  function baseFixture() {
    setUpConfig();
    setUpModel([aboutRoute]);
    setUpGeneratedPage("/about", MATCHING_MARKDOWN);
    setUpLlmsTxt(`# Test Site\n\n- [About](/about.md)\n`);
  }

  // --- §1.4: silent passes on the states that matter most ---

  it("reports a drift failure, not a silent pass, when a live route now 404s/500s", async () => {
    baseFixture();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));

    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(result.failures.some((f) => f.check === "drift" && f.path === "/about")).toBe(true);
    expect(result.unchecked.some((u) => u.path === "/about")).toBe(false);
  });

  it("reports a drift failure, not a silent pass, when the content boundary vanishes", async () => {
    baseFixture();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html><body>no boundary here</body></html>", { status: 200 })));

    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(result.failures.some((f) => f.check === "drift" && f.path === "/about")).toBe(true);
  });

  it("reports an unreachable server as unchecked, not as a pass and not as a failure", async () => {
    baseFixture();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      })
    );

    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(result.unchecked.some((u) => u.check === "drift" && u.path === "/about")).toBe(true);
    expect(result.failures.some((f) => f.path === "/about")).toBe(false);
  });

  it("passes cleanly when live content matches generated output exactly", async () => {
    baseFixture();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(MATCHING_HTML, { status: 200 })));

    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(result.failures.some((f) => f.check === "drift")).toBe(false);
  });

  // --- §1.5: validate without --server must not silently report success ---

  it("fails when run with no --server and no explicit acknowledgement", async () => {
    baseFixture();

    const result = await runValidate({ repoRoot });

    expect(result.failures.some((f) => f.check === "drift" && f.path === "*")).toBe(true);
  });

  it("does not fail, but reports unchecked, when the operator explicitly acknowledges skipping drift checking", async () => {
    baseFixture();

    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });

    expect(result.failures.some((f) => f.check === "drift" && f.path === "*")).toBe(false);
    expect(result.unchecked.some((u) => u.check === "drift" && u.path === "*")).toBe(true);
  });

  // --- §1.7: discovery integrity must parse spec-conformant llms.txt, not just AgentSurface's own format ---

  it("validates discovery links in a spec-conformant llms.txt that AgentSurface did not generate", async () => {
    setUpConfig();
    setUpModel([aboutRoute]);
    setUpGeneratedPage("/about", MATCHING_MARKDOWN);
    mkdirSync(join(repoRoot, "public"), { recursive: true });
    writeFileSync(join(repoRoot, "public", "about.md"), MATCHING_MARKDOWN);
    // No "Markdown:" suffix anywhere — a plain, hand-authored, llmstxt.org v2 file.
    setUpLlmsTxt(`# Test Site\n\n> A hand-written summary.\n\n## Docs\n\n- [About](/about.md): the about page\n`);

    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });

    expect(result.checkedDiscoveryLinks).toBe(1);
    expect(result.failures.some((f) => f.check === "discovery-integrity")).toBe(false);
  });

  it("rejects a local llms.txt without its H1 first", async () => {
    baseFixture();
    setUpLlmsTxt(ownershipHeader("old model") + "# Test Site\n");
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });
    expect(result.failures).toContainEqual(expect.objectContaining({ check: "discovery-integrity", path: "/llms.txt" }));
  });

  it("rejects a Markdown link that exists only in AgentSurface's internal directory", async () => {
    baseFixture();
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });
    expect(result.failures).toContainEqual(expect.objectContaining({ check: "discovery-integrity", path: "/about.md" }));
  });

  it("fails when the preview serves a 500 for /llms.txt", async () => {
    baseFixture();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) =>
      new Response(String(input).endsWith("/llms.txt") ? "error" : MATCHING_HTML,
        { status: String(input).endsWith("/llms.txt") ? 500 : 200 })));
    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });
    expect(result.failures).toContainEqual(expect.objectContaining({ check: "discovery-integrity", path: "/llms.txt", message: expect.stringContaining("500") }));
  });

  it("rejects a preview SPA fallback at /llms.txt and an unavailable listed page", async () => {
    baseFixture();
    setUpLlmsTxt("# Test Site\n\n## Pages\n\n- [Missing](/missing)\n");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/llms.txt") return new Response("<html>fallback</html>", { status: 200, headers: { "content-type": "text/html" } });
      if (path === "/missing") return new Response("Not Found", { status: 404 });
      return new Response(MATCHING_HTML, { status: 200 });
    }));
    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });
    expect(result.failures).toContainEqual(expect.objectContaining({ check: "discovery-integrity", path: "/llms.txt" }));
    expect(result.failures).toContainEqual(expect.objectContaining({ check: "discovery-integrity", path: "/missing" }));
  });

  it("detects a stale but valid llms.txt on the preview", async () => {
    baseFixture();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) =>
      new Response(String(input).endsWith("/llms.txt") ? "# Old Site\n" : MATCHING_HTML, { status: 200 })));
    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });
    expect(result.failures).toContainEqual(expect.objectContaining({ check: "discovery-integrity", path: "/llms.txt", message: expect.stringContaining("differs") }));
  });

  // --- §1.8: model version is checked before use ---

  it("refuses to run against a model written by a different model version", async () => {
    setUpConfig();
    const modelDir = join(repoRoot, ".agentsurface", "model");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "meta.json"), JSON.stringify({ version: "9.9", generatedAt: new Date().toISOString() }), "utf-8");
    writeFileSync(join(modelDir, "routes.json"), JSON.stringify([aboutRoute]), "utf-8");

    await expect(runValidate({ repoRoot, acknowledgeNoServer: true })).rejects.toThrow(/agentsurface inspect/i);
  });

  it("reports a missing public Markdown target referenced by the route manifest", async () => {
    setUpConfig();
    writeConfig(repoRoot, { ...DEFAULT_CONFIG, site: { name: "Test Site", hostnames: [] }, output: { dir: "public", markdownDir: "public/agentsurface/pages" } });
    setUpModel([aboutRoute]);
    const dir = join(repoRoot, "public", "agentsurface");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "routes.json"), JSON.stringify({
      meta: { generatedBy: "AgentSurface" },
      routes: [{ path: "/about", title: "About", htmlUrl: "/about", markdownUrl: "/agentsurface/pages/about.md", surfaceType: "static-content", sourceFiles: ["app/about/page.tsx"], requirements: [] }],
    }), "utf-8");
    setUpLlmsTxt("# Test Site\n");

    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });

    expect(result.failures.some((f) => f.check === "discovery-integrity" && f.path.includes("about.md"))).toBe(true);
  });

  it("reports missing local discovery sources and checks an HTML-only manifest route against the preview", async () => {
    setUpConfig();
    writeConfig(repoRoot, { ...DEFAULT_CONFIG, site: { name: "Test Site", hostnames: ["example.test"] }, output: { dir: "public", markdownDir: "public/agentsurface/pages" } });
    setUpModel([aboutRoute]);
    const dir = join(repoRoot, "public", "agentsurface");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "routes.json"), JSON.stringify({
      meta: { generatedBy: "AgentSurface" },
      routes: [{ path: "/about", title: "About", htmlUrl: "https://example.test/about", markdownUrl: null, surfaceType: "interactive", sourceFiles: ["src/App.tsx"], requirements: [] }],
    }), "utf-8");
    setUpLlmsTxt("# Test Site\n");
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:4173" });

    expect(result.failures.some((f) => f.check === "discovery-integrity" && f.path === "src/App.tsx")).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(new URL("http://localhost:4173/about"));
    expect(result.checkedDiscoveryLinks).toBe(1);
  });

  it("uses the canonical trailing slash when checking a static route's content drift", async () => {
    setUpConfig();
    const trailingRoute = { ...aboutRoute, path: "/about/" };
    setUpModel([trailingRoute]);
    setUpGeneratedPage("/about/", MATCHING_MARKDOWN);
    setUpLlmsTxt("# Test Site\n");
    const fetchMock = vi.fn(async () => new Response(MATCHING_HTML, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(fetchMock).toHaveBeenCalledWith("http://localhost:3000/about/");
  });

  it("reportHasPassFailAndUncheckedRecords", async () => {
    baseFixture();
    setUpLlmsTxt("# Test Site\n\n- [Missing](/missing.md)\n");
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });

    expect(result.records.map((record) => record.status)).toEqual(expect.arrayContaining(["pass", "fail", "unchecked"]));
    expect(result.records).toContainEqual(expect.objectContaining({ check: "capability-truthfulness", status: "unchecked" }));
  });

  it("reportIsValidJson", async () => {
    baseFixture();
    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });
    const report = writeValidationReport(repoRoot, result);

    expect(JSON.parse(readFileSync(report.path, "utf-8")).records).toEqual(result.records);
    expect(report.conflict).toBe(false);
  });

  it("reportMarksUnreachableRouteUnchecked", async () => {
    baseFixture();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("failed https://user:secret@example.com/private?q=secret"); }));

    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(result.records).toContainEqual(expect.objectContaining({ check: "route-reachability", path: "/about", status: "unchecked" }));
    expect(JSON.stringify(result.records)).not.toContain("secret");
    expect(JSON.stringify(result.unchecked)).not.toContain("secret");
  });

  it("unreachableCanonicalRouteFails", async () => {
    baseFixture();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));

    const result = await runValidate({ repoRoot, serverBaseUrl: "http://localhost:3000" });

    expect(result.failures.some((failure) => failure.check === "route-reachability" && failure.path === "/about")).toBe(true);
  });

  it("validatesProductDestinationAgainstAnInspectedPublicRoute", async () => {
    const productRoute: RouteRecord = { ...aboutRoute, path: "/products/1", sourceFiles: ["public/products/1/index.html"] };
    writeConfig(repoRoot, { ...DEFAULT_CONFIG, site: { name: "Test", hostnames: ["shop.example.test"] } });
    setUpModel([productRoute]);
    writeFileSync(join(repoRoot, ".agentsurface", "model", "entities.json"), JSON.stringify([{
      id: "sku:1", kind: "product", label: "Widget", sourceFiles: ["public/products/1/index.html"], provenance: [],
      attributes: [], market: [], locale: null, canonicalPageUrl: "/products/1",
    }]));
    setUpLlmsTxt("# Test Site\n");

    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });

    expect(result.failures.some((failure) => failure.check === "catalog-destination")).toBe(false);
    expect(result.records).toContainEqual(expect.objectContaining({ check: "catalog-destination", status: "pass" }));
  });

  it("failsCatalogDestinationWhenTheProductRouteIsNotInspected", async () => {
    writeConfig(repoRoot, { ...DEFAULT_CONFIG, site: { name: "Test", hostnames: ["shop.example.test"] } });
    setUpModel([aboutRoute]);
    writeFileSync(join(repoRoot, ".agentsurface", "model", "entities.json"), JSON.stringify([{
      id: "sku:1", kind: "product", label: "Widget", sourceFiles: [], provenance: [], attributes: [], market: [], locale: null,
      canonicalPageUrl: "/products/1",
    }]));
    setUpLlmsTxt("# Test Site\n");

    const result = await runValidate({ repoRoot, acknowledgeNoServer: true });

    expect(result.failures).toContainEqual(expect.objectContaining({ check: "catalog-destination", path: "entity:sku:1" }));
  });
});
