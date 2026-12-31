import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AstroAdapter } from "./astro.js";

describe("AstroAdapter", () => {
  let rootDir: string;
  const adapter = new AstroAdapter();
  const write = (path: string, content: string) => {
    const absolute = join(rootDir, path);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, content, "utf-8");
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "agentsurface-astro-"));
    write("astro.config.mjs", "export default {};");
    write("package.json", JSON.stringify({ dependencies: { astro: "^5.0.0" } }));
  });
  afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

  it("detects Astro from config and package metadata", async () => {
    expect(await adapter.detect({ rootDir })).toEqual({ framework: "astro", confidence: 1, evidence: ["astro.config.mjs", "package.json"] });
  });

  it("discovers literal HTML pages and a verified layout boundary", async () => {
    write("src/pages/index.astro", "<main>Home</main>");
    write("src/pages/about.astro", "---\nimport Layout from '../layouts/Layout.astro';\n---\n<Layout>About</Layout>");
    write("src/layouts/Layout.astro", "<main><slot /></main>");
    write("src/pages/guide/index.md", "# Guide");
    const routes = await adapter.inspectRoutes({ rootDir });
    expect(routes.map((route) => route.path)).toEqual(["/", "/about", "/guide"]);
    expect(routes.find((route) => route.path === "/about")?.contentBoundaryTag).toBe("main");
    expect(routes.find((route) => route.path === "/about")?.sourceFiles).toEqual(["src/pages/about.astro"]);
  });

  it("keeps dynamic routes unresolved and excludes endpoints and error pages", async () => {
    write("src/pages/posts/[slug].astro", "<main>Post</main>");
    write("src/pages/llms.txt.ts", "export const GET = () => new Response('text')");
    write("src/pages/404.astro", "<main>Not found</main>");
    const routes = await adapter.inspectRoutes({ rootDir });
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ path: "/posts/[slug]", classification: "unknown", dynamicSegments: ["slug"] });
  });

  it("does not publish a page with an explicit noindex directive", async () => {
    write("src/pages/preview.astro", `<meta name="robots" content="noindex, nofollow" /><main>Preview</main>`);
    const [route] = await adapter.inspectRoutes({ rootDir });
    expect(route.classification).toBe("unknown");
    expect(route.contentBoundaryTag).toBeNull();
  });
});
