import { branchSpec, trackBranchRequest } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { composerAudit, javascriptAudit, matches } from "./audit";
import { composerInput, parseToolReport } from "./runner";
import { type LockPair, readBranch } from "./source";

const drupal: LockPair = {
  root: { directory: "site", manager: "composer" },
  manifest: JSON.stringify({ require: { "drupal/example": "^1.0" } }),
  lock: JSON.stringify({
    packages: [
      { name: "drupal/example", version: "1.1.0", require: { "drupal/core": "~10.6.0" } },
      { name: "drupal/core", version: "10.6.23" },
    ],
    "packages-dev": [{ name: "test/helper", version: "1.0.0" }],
  }),
};

describe("locked inventory", () => {
  it("finds a Drupal module, picking the first release outside every affected range", () => {
    const result = composerAudit(
      drupal,
      {
        advisories: {
          "drupal/example": [
            { advisoryId: "SA-CONTRIB-1", severity: "high", affectedVersions: "<1.1.1" },
            { advisoryId: "SA-CONTRIB-2", severity: "moderate", affectedVersions: ">=1.0.0,<1.1.2" },
          ],
        },
      },
      new Map([["drupal/example", ["2.0.0", "1.2.1", "1.1.1", "1.1.2"]]]),
    );
    expect(result.packages.map((p) => p.kind)).toEqual(["direct", "indirect", "development"]);
    expect(result.findings.map((f) => f.fix)).toEqual(["1.1.2", "1.1.2"]);
    expect(
      result.packages.filter((p) => matches(p.manager, "<10.6.24", p.version) && p.name === "drupal/core"),
    ).toHaveLength(1);
  });
  it("respects the parent constraint and refuses unreadable reports", () => {
    const report = {
      advisories: { "drupal/core": [{ advisoryId: "SA-CORE-1", affectedVersions: "<11.0.0" }] },
    };
    expect(composerAudit(drupal, report, new Map([["drupal/core", ["11.0.1"]]])).findings[0]?.decision).toBe(
      "major",
    );
    expect(() => composerAudit(drupal, {}, new Map())).toThrow();
    expect(() => composerAudit(drupal, { advisories: ["bad"] }, new Map())).toThrow();
  });
  it("finds the affected indirect copy in a Next application", () => {
    const pair: LockPair = {
      root: { directory: ".", manager: "npm" },
      manifest: JSON.stringify({ dependencies: { next: "^15.0.0", cookie: "^2.0.0" } }),
      lock: JSON.stringify({ packages: { "node_modules/next": { dependencies: { cookie: "^1.0.0" } } } }),
    };
    const report = {
      Results: [
        {
          Target: "package-lock.json",
          Packages: [
            { Name: "next", Version: "15.1.0" },
            { Name: "cookie", Version: "2.0.1" },
            { Name: "cookie", Version: "1.0.0" },
            { Name: "tester", Version: "3.1.0", Dev: true },
          ],
          Vulnerabilities: [
            {
              PkgName: "cookie",
              InstalledVersion: "1.0.0",
              VulnerabilityID: "CVE-TEST",
              Severity: "HIGH",
              FixedVersion: "1.0.3, 2.0.1",
            },
          ],
        },
      ],
    };
    const result = javascriptAudit(pair, report);
    expect(result.packages.map((p) => p.kind)).toEqual(["direct", "direct", "indirect", "development"]);
    expect(result.findings).toMatchObject([
      { name: "cookie", kind: "indirect", version: "1.0.0", fix: "1.0.3", severity: "high" },
    ]);
    expect(() => javascriptAudit(pair, { Results: [] })).toThrow();
  });
  it.each(["yarn", "npm"] as const)(
    "uses the resolved %s root when ranges overlap between copies",
    (manager) => {
      const pair: LockPair = {
        root: { directory: ".", manager },
        manifest: JSON.stringify({
          dependencies: { "@example/lib": "^1.0.0" },
          devDependencies: { tool: "^2.0.0" },
        }),
        lock:
          manager === "yarn"
            ? [
                '"@example/lib@^1.0.0":',
                '  version "1.9.0"',
                '"@example/lib@~1.1.0", "@example/lib@>=1.1.0 <1.2.0":',
                '  version "1.1.0"',
                "tool@^2.0.0:",
                '  version "2.8.0"',
                "tool@~2.1.0:",
                '  version "2.1.0"',
              ].join("\n")
            : JSON.stringify({
                packages: {
                  "node_modules/@example/lib": { version: "1.9.0" },
                  "node_modules/tool": { version: "2.8.0" },
                  "node_modules/parent": { dependencies: { "@example/lib": "~1.1.0", tool: "~2.1.0" } },
                  "node_modules/parent/node_modules/@example/lib": { version: "1.1.0" },
                  "node_modules/parent/node_modules/tool": { version: "2.1.0" },
                },
              }),
      };
      const report = {
        Results: [
          {
            Target: manager === "yarn" ? "yarn.lock" : "package-lock.json",
            Packages: [
              { Name: "@example/lib", Version: "1.9.0" },
              { Name: "@example/lib", Version: "1.1.0" },
              { Name: "tool", Version: "2.8.0" },
              { Name: "tool", Version: "2.1.0" },
            ],
            Vulnerabilities: [
              {
                PkgName: "@example/lib",
                InstalledVersion: "1.1.0",
                VulnerabilityID: "CVE-TEST",
                Severity: "HIGH",
                FixedVersion: "1.1.2",
              },
            ],
          },
        ],
      };
      const result = javascriptAudit(pair, report);
      expect(result.packages.map((p) => p.kind)).toEqual(["direct", "indirect", "development", "indirect"]);
      expect(result.findings).toMatchObject([{ kind: "indirect", fix: "1.1.2", decision: "compatible" }]);
    },
  );
  it("honours every selector of an indirect Yarn copy and leaves unknown selectors for review", () => {
    const report = {
      Results: [
        {
          Target: "yarn.lock",
          Packages: [{ Name: "lib", Version: "1.1.0" }],
          Vulnerabilities: [
            {
              PkgName: "lib",
              InstalledVersion: "1.1.0",
              VulnerabilityID: "CVE-TEST",
              Severity: "HIGH",
              FixedVersion: "1.1.2",
            },
          ],
        },
      ],
    };
    const check = (selectors: string) =>
      javascriptAudit(
        {
          root: { directory: ".", manager: "yarn" },
          manifest: "{}",
          lock: selectors + ':\n  version "1.1.0"',
        },
        report,
      ).findings[0];
    expect(check("lib@^1.0.0")).toMatchObject({ fix: "1.1.2", decision: "compatible" });
    expect(check("lib@^1.0.0, lib@1.1.0")).toMatchObject({ fix: null, decision: "major" });
    expect(check("lib@^1.0.0, lib@unknown")).toMatchObject({ fix: null, decision: "review" });
  });
  it("distinguishes composer and npm constraints and leaves unknown versions for review", () => {
    expect(matches("composer", "~1.2", "1.8.0")).toBe(true);
    expect(matches("npm", "~1.2", "1.8.0")).toBe(false);
    expect(matches("composer", "1.2", "1.2.1")).toBe(false);
    expect(matches("composer", "^10.2 || ^11.0", "11.0.1")).toBe(true);
    expect(matches("composer", "dev-main", "1.2.3")).toBeNull();
  });
});

const spec = branchSpec.parse({
  provider: "github",
  repository: "org/site",
  branch: "release/live",
  role: "production",
  roots: [drupal.root],
  expiresAt: "2030-01-01T00:00:00.000Z",
});
describe("provider reads", () => {
  it("encodes GitLab project, branch and file paths and refuses a malformed commit", async () => {
    const source = branchSpec.parse({ ...spec, provider: "gitlab" });
    const sha = "d".repeat(40);
    const api = "https://gitlab.com/api/v4/projects/org%2Fsite/repository";
    const urls: string[] = [];
    await readBranch(source, null, new AbortController().signal, async (url, options) => {
      expect(options?.redirect).toBe("error");
      urls.push(String(url));
      return urls.length === 1 ? Response.json({ commit: { id: sha } }) : new Response("{}");
    });
    expect(urls).toEqual([
      api + "/branches/release%2Flive",
      api + "/files/site%2Fcomposer.json/raw?ref=" + sha,
      api + "/files/site%2Fcomposer.lock/raw?ref=" + sha,
    ]);
    await expect(
      readBranch(source, null, new AbortController().signal, async () =>
        Response.json({ commit: { id: "main" } }),
      ),
    ).rejects.toThrow();
  });
  it.each(["github", "bitbucket"] as const)(
    "reads only the declared pair pinned to a single %s commit",
    async (provider) => {
      const sha = "c".repeat(40);
      const urls: string[] = [];
      const result = await readBranch(
        { ...spec, provider },
        null,
        new AbortController().signal,
        async (url, options) => {
          expect(options?.redirect).toBe("error");
          urls.push(String(url));
          return urls.length === 1
            ? Response.json({ commit: { sha }, target: { hash: sha } })
            : new Response(urls.length === 2 ? drupal.manifest : drupal.lock);
        },
      );
      expect(result).toEqual({ commit: sha, pairs: [drupal] });
      expect(urls).toHaveLength(3);
      for (const url of urls.slice(1)) expect(url).toContain(sha);
      expect(urls[1]).toContain("site/composer.json");
      expect(urls[2]).toContain("site/composer.lock");
    },
  );
  it("rejects bad paths, misplaced credentials and an inaccessible provider", async () => {
    expect(trackBranchRequest.safeParse({ ...spec, repository: "https://host/path" }).success).toBe(false);
    expect(branchSpec.safeParse({ ...spec, roots: [{ ...drupal.root, directory: "../site" }] }).success).toBe(
      false,
    );
    await expect(
      readBranch(
        spec,
        null,
        new AbortController().signal,
        async () => new Response("offline", { status: 503 }),
      ),
    ).rejects.toThrow();
  });
});

describe("isolated audit", () => {
  it("fails closed when a registry could not be queried, even if the report says empty", () => {
    const empty = '{"advisories":[]}';
    expect(() => parseToolReport(0, ["The repository could not be fully loaded"], empty, true)).toThrow();
    expect(() => parseToolReport(1, [], empty, true)).toThrow();
    expect(() => parseToolReport(0, [], "OK", true)).toThrow();
    expect(() => parseToolReport(127, [], empty, false)).toThrow();
    expect(parseToolReport(0, [], empty, true)).toEqual({ advisories: [] });
  });
  it("drops repository scripts, plugins and audit overrides, refusing arbitrary registries", () => {
    const input = {
      repositories: [{ type: "composer", url: "https://packages.drupal.org/8" }],
      scripts: { "pre-install-cmd": "untrusted" },
      config: { audit: { ignore: ["something"] } },
    };
    expect(JSON.parse(composerInput(JSON.stringify(input)))).toEqual({
      name: "audit/project",
      version: "1.0.0",
      repositories: input.repositories,
    });
    expect(() =>
      composerInput(
        JSON.stringify({ ...input, repositories: [{ type: "composer", url: "https://invalid.example" }] }),
      ),
    ).toThrow();
  });
});
