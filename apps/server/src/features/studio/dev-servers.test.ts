import { studioSetup } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { nodeVersionFor, type RepositoryFacts, serversOf, upFrom, VITE_CONFIG_PATH } from "./dev-servers";

const site = (
  directory: string,
  more: Partial<RepositoryFacts["packages"][number]> = {},
): RepositoryFacts["packages"][number] => ({
  directory,
  name: directory === "" ? "root" : (directory.split("/").at(-1) ?? null),
  scripts: {},
  uses: [],
  files: ["package.json"],
  node: null,
  packageManager: null,
  ...more,
});
const facts = (
  packages: RepositoryFacts["packages"],
  more: Partial<RepositoryFacts> = {},
): RepositoryFacts => ({
  branch: "main",
  packages,
  locks: {},
  nodeFiles: {},
  ...more,
});

describe("the development servers of a repository", () => {
  it("are a workspace's sites, with the script of each, and not the packages that go with them", () => {
    const found = serversOf(
      facts(
        [
          site("", { scripts: { dev: "turbo dev" }, node: ">=26.15.1" }),
          site("apps/starter", {
            uses: ["next"],
            scripts: { dev: "next dev -p 3001" },
            files: ["next.config.js"],
          }),
          site("apps/shop", {
            uses: ["next"],
            scripts: { dev: "wireit", start: "next start" },
            files: ["next.config.mjs"],
          }),
          site("packages/ui", { uses: ["next", "vite"], scripts: { build: "tsc" } }),
        ],
        { locks: { "": ["yarn.lock"] } },
      ),
      "shop_front",
    );

    expect(found.map(({ directory, framework }) => [directory, framework])).toEqual([
      ["apps/shop", "Next.js"],
      ["apps/starter", "Next.js"],
      ["", null],
    ]);
    expect(found[0]).toEqual({
      directory: "apps/shop",
      packageName: "shop",
      framework: "Next.js",
      setup: {
        directory: "apps/shop",
        node: "26",
        install: null,
        command: "yarn dev",
        port: 3000,
        host: null,
      },
    });
    expect(found[1]?.setup).toMatchObject({ command: "yarn dev", port: 3001 });
    expect(found[2]?.setup).toMatchObject({ directory: "", command: "yarn dev", port: 3000 });
  });

  it("are found by what is asked for above them, the one the repository is named after first", () => {
    const found = serversOf(
      facts(
        [
          site("", { uses: ["next"], node: "24.x" }),
          site("apps/a-starter", { scripts: { dev: "next dev" } }),
          site("apps/our_shop", { scripts: { dev: "wireit" }, files: ["next.config.js"] }),
          site("packages/config", { files: ["index.js"], scripts: { build: "tsc" } }),
        ],
        { locks: { "": ["yarn.lock"] } },
      ),
      "our-shop_front",
    );
    expect(found.map(({ directory, framework }) => [directory, framework])).toEqual([
      ["apps/our_shop", "Next.js"],
      ["apps/a-starter", "Next.js"],
    ]);
    expect(found[0]?.setup).toMatchObject({ command: "yarn dev", node: "24" });
  });

  it("are not what only builds something again at each change", () => {
    for (const dev of [
      "tsc --watch --preserveWatchOutput",
      "rimraf dist/ && tsc -p . -w",
      "npx tailwindcss -i ./in.css -o ./out.css --watch",
      "esbuild src/index.ts --watch --outdir=dist",
    ]) {
      expect(serversOf(facts([site("packages/ui", { scripts: { dev } })]), "x"), dev).toEqual([]);
    }
    expect(serversOf(facts([site("", { scripts: { dev: "tsx --watch=no server.ts" } })]), "x")).toHaveLength(
      1,
    );
  });

  it("are started by their own command when their script would not listen where it is told", () => {
    const [shop] = serversOf(
      facts([
        site("web", { uses: ["astro", "vite"], scripts: { dev: "astro dev" }, files: ["astro.config.mjs"] }),
      ]),
      "shop",
    );
    expect(shop).toMatchObject({
      framework: "Astro",
      setup: { command: 'astro dev --port "$PORT"', host: "localhost", node: "24" },
    });
  });

  it("are the Studio's own way for Vite at the root, and Vite with the Studio's config anywhere else", () => {
    const vite = { uses: ["vite"], scripts: { dev: "vite" }, files: ["index.html", "vite.config.ts"] };
    expect(serversOf(facts([site("", vite)]), "site")).toEqual([
      { directory: "", packageName: "root", framework: "Vite", setup: null },
    ]);
    expect(serversOf(facts([site("front", vite)]), "site")[0]?.setup?.command).toBe(
      `vite dev --port "$PORT" --strictPort --config ${VITE_CONFIG_PATH}`,
    );
  });

  it("are started with the script and the tool the project names, whatever its lockfile", () => {
    const start = (scripts: Record<string, string>, more = {}, locks = {}) =>
      serversOf(
        facts([site("", { uses: ["next"], files: ["next.config.js"], scripts, ...more })], { locks }),
        "site",
      )[0]?.setup?.command;
    expect(start({ dev: "next dev" })).toBe("npm run dev");
    expect(start({ dev: "next dev" }, {}, { "": ["package-lock.json"] })).toBe("npm run dev");
    expect(start({ dev: "next dev" }, {}, { "": ["bun.lock"] })).toBe("bun run dev");
    expect(start({ dev: "next dev" }, { packageManager: "pnpm@11.1.0" }, { "": ["yarn.lock"] })).toBe(
      "pnpm dev",
    );
    expect(start({ start: "next dev --turbopack" })).toBe("npm run start");
    // What starts the built site is no development server.
    expect(start({ start: "next start", serve: "node server.js" })).toBe("next dev");
  });

  it("are none in a repository without any, whatever else it has", () => {
    expect(serversOf(facts([]), "site")).toEqual([]);
    expect(serversOf(facts([site("core", { scripts: { build: "gulp" }, uses: [] })]), "cms")).toEqual([]);
  });

  it("are always something the panel can be asked for", () => {
    const all = [
      "next",
      "nuxt",
      "astro",
      "@sveltejs/kit",
      "@react-router/dev",
      "gatsby",
      "@angular/cli",
    ].flatMap((uses) =>
      serversOf(
        facts([
          site("apps/site", {
            uses: [uses],
            files: [
              "next.config.ts",
              "nuxt.config.ts",
              "astro.config.ts",
              "svelte.config.js",
              "react-router.config.ts",
              "gatsby-config.js",
              "angular.json",
            ],
          }),
        ]),
        "site",
      ),
    );
    expect(all).toHaveLength(7);
    for (const { setup } of all) {
      expect(studioSetup.parse(setup)).toEqual(setup);
    }
  });
});

describe("the version of Node of a preview", () => {
  it.each([
    [">=26.15.1", "26"],
    [">=18", "24"],
    ["^22.0.0", "22"],
    ["22.x || 24.x", "24"],
    [">=20 <24", "22"],
    ["v24.11.0", "24"],
    ["22.11.0", "22"],
    [">24", "26"],
    [">22.4", "24"],
    ["18 - 22", "22"],
    ["^18.17.0 || >=20.5.0", "24"],
    ["~26.1", "26"],
    ["*", "24"],
    // No image for these: the nearest.
    ["20.11.0", "22"],
    ["^16", "22"],
    ["25", "26"],
    [">=28", "26"],
  ])("is, for %s, %s", (asked, version) => {
    expect(nodeVersionFor([asked])).toBe(version);
  });

  it("goes by the first that says something, and by the usual one without any", () => {
    expect(nodeVersionFor(["lts/jod", "^22"])).toBe("22");
    expect(nodeVersionFor([">= 22 < 23"])).toBe("22");
    expect(nodeVersionFor(["26", "^22"])).toBe("26");
    expect(nodeVersionFor([])).toBe("24");
  });
});

it("goes from a folder up to the repository's root", () => {
  expect(upFrom("apps/site")).toEqual(["apps/site", "apps", ""]);
  expect(upFrom("")).toEqual([""]);
});
