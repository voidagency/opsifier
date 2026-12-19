import { type PanelProfile, publicationGrant } from "@opsifier/contract";
import { describe, expect, it, vi } from "vitest";
import { publicationGrants } from "../../core/db/schema";
import { call, createTestContext, setupAdmin, signInMember, TEST_ORIGIN } from "../../testing/harness";
import { track, untrack } from "../dependency-watch/service";
import { validateManifest } from "./files";
import { eligible, inWindow, mergeGreen, permits, propose, transport } from "./hosts";

const grant = publicationGrant.parse({
  sourceId: "src",
  account: "maintenance",
  kind: "github-installation",
  expiresAt: "2030-01-01T00:00:00.000Z",
});
const branch = "security/fix",
  commit = "a".repeat(40),
  head = "b".repeat(40),
  repository = "org/shop";
const p = {
  project: "shop",
  repository,
  branch,
  commit,
  base: "main",
  runId: "one",
  advisory: "CVE-1",
  description: "proof",
  sourceId: "src",
  grant,
  now: () => 0,
  files: new Map([["composer.lock", "fixed"]]),
};
describe("scoped publication", () => {
  it("enforces UTC windows and gives blackout periods priority", () => {
    const profile = {
      windows: [{ days: [1], start: "12:00", end: "16:00" }],
      blackouts: [{ days: [1], start: "13:00", end: "15:00" }],
    } as PanelProfile;
    const monday = (h: number) => new Date(Date.UTC(2026, 11, 14, h));
    expect([11, 12, 13, 14, 15, 16].map((h) => inWindow(profile, monday(h)))).toEqual([
      false,
      true,
      false,
      false,
      true,
      false,
    ]);
    expect(inWindow(profile, new Date(Date.UTC(2026, 11, 15, 12)))).toBe(false);
  });
  it("refuses a different project source, protected, base, forbidden, out-of-scope or expired targets", () => {
    for (const name of [
      "preprod",
      "develop",
      "master",
      "main",
      "prod",
      "securityx/fix",
      "security/../fix",
      "opsifier",
    ])
      expect(permits(grant, "src", name, "main", false, 0)).toBe(false);
    expect(permits(grant, "src", branch, "main", false, 0)).toBe(true);
    expect(permits(grant, "src", branch, "main", true, 0)).toBe(false);
    expect(permits(grant, "src", branch, branch, false, 0)).toBe(false);
    expect(permits(grant, "other", branch, "main", false, 0)).toBe(false);
    expect(permits(grant, "src", branch, "main", false, Date.parse(grant.expiresAt))).toBe(false);
  });
  it.each(["github", "bitbucket"] as const)(
    "updates one PR and refuses branch drift and protection on %s",
    async (provider) => {
      const gh = provider === "github";
      let current: string | null = null,
        opened = 0,
        edited = 0,
        protectedTarget = false;
      const api = vi.fn(async (path: string, method = "GET", body?: unknown) => {
        if (path.startsWith("/branches/") || path.startsWith("/refs/branches/")) {
          const sha = path.endsWith("/main") ? commit : current;
          return !sha ? null : gh ? { protected: false, commit: { sha } } : { target: { hash: sha } };
        }
        if (path.startsWith("/rules/")) return protectedTarget ? [{}] : [];
        if (path.startsWith("/branch-restrictions"))
          return { values: protectedTarget ? [{ branch_match_kind: "glob", pattern: "security/*" }] : [] };
        if (path.includes("?"))
          return gh
            ? opened
              ? [{ number: 4, head: { ref: branch, repo: { full_name: repository } }, base: { ref: "main" } }]
              : []
            : {
                values: opened
                  ? [
                      {
                        id: 4,
                        source: { branch: { name: branch }, repository: { full_name: repository } },
                        destination: { branch: { name: "main" } },
                      },
                    ]
                  : [],
              };
        if (path.startsWith("/git/commits/")) return { tree: { sha: commit } };
        if (path === "/git/trees" || path === "/git/commits") return { sha: head };
        if (path === "/src" || path.startsWith("/git/refs")) {
          if (method === "PATCH") expect(body).toMatchObject({ force: false });
          current = head;
          return {};
        }
        if (path.startsWith("/pull")) {
          if (method === "POST") opened++;
          else edited++;
          return gh ? { number: 4 } : { id: 4 };
        }
        throw Error(path);
      });
      const prior = await propose(api, { ...p, provider });
      await propose(api, { ...p, provider, prior });
      expect([opened, edited]).toEqual([1, 1]);
      protectedTarget = true;
      await expect(propose(api, { ...p, provider, prior })).rejects.toThrow();
      protectedTarget = false;
      current = commit;
      await expect(propose(api, { ...p, provider, prior })).rejects.toThrow();
      expect([opened, edited]).toEqual([1, 1]);
    },
  );
  it.each(["github", "bitbucket"] as const)(
    "does not change a %s branch protected during preparation",
    async (provider) => {
      const gh = provider === "github";
      let protectedNow = false;
      const writes: string[] = [];
      const api = async (path: string, method = "GET") => {
        if (path.startsWith("/branches/") || path.startsWith("/refs/branches/"))
          return path.endsWith("/main")
            ? gh
              ? { protected: false, commit: { sha: commit } }
              : { target: { hash: commit } }
            : null;
        if (path.startsWith("/rules/")) return protectedNow ? [{}] : [];
        if (path.startsWith("/branch-restrictions"))
          return { values: protectedNow ? [{ branch_match_kind: "glob", pattern: "security/*" }] : [] };
        if (path.includes("?")) {
          protectedNow = true;
          return gh ? [] : { values: [] };
        }
        if (path.startsWith("/git/commits/")) return { tree: { sha: commit } };
        if (path === "/git/trees" || path === "/git/commits") return { sha: head };
        if (method !== "GET") writes.push(path);
        throw Error("Unexpected provider request");
      };
      await expect(propose(api, { ...p, provider })).rejects.toThrow();
      expect(writes).toEqual([]);
    },
  );

  it.each(["retargeted", "new base", "draft", "different branch", "different repository"])(
    "checks the PR again after CI before merging (%s)",
    async (drift) => {
      let checked = false;
      const merges: string[] = [];
      const api = async (path: string, method = "GET") => {
        if (method === "PUT") {
          merges.push(path);
          return { merged: true };
        }
        if (path.includes("check-runs"))
          return {
            total_count: 1,
            check_runs: [{ head_sha: head, status: "completed", conclusion: "success" }],
          };
        if (path.includes("status")) {
          checked = true;
          return { state: "success", total_count: 1, sha: head };
        }
        return {
          merged: false,
          draft: checked && drift === "draft",
          state: "open",
          mergeable_state: "clean",
          head: {
            sha: head,
            ref: checked && drift === "different branch" ? "other" : branch,
            repo: { full_name: checked && drift === "different repository" ? "other/shop" : repository },
          },
          base: {
            sha: checked && drift === "new base" ? "e".repeat(40) : commit,
            ref: checked && drift === "retargeted" ? "prod" : "main",
          },
        };
      };
      const result = await mergeGreen(api, {
        ...p,
        id: 4,
        baseSha: commit,
        provider: "github",
        head,
        state: "open",
        updatedAt: "",
      });
      expect(checked).toBe(true);
      expect(merges).toEqual([]);
      expect(result).toBe("failed");
    },
  );
  it("never exposes a provider error and rechecks the grant before each request", async () => {
    const request = vi.fn(async () => new Response("private", { status: 403 }));
    const api = transport("github", repository, "Bearer private", () => AbortSignal.abort(), request);
    await expect(api("/pulls")).rejects.toThrow(/^Publication was refused/);
    const revoked = transport(
      "github",
      repository,
      "Bearer private",
      () => {
        throw Error("secret");
      },
      request,
    );
    await expect(revoked("/pulls")).rejects.toThrow(/^Publication was refused/);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("refuses script changes and unrelated packages", () => {
    const a = { dependencies: { dep: "1.0.0" }, scripts: { test: "npm test" } },
      names = new Set(["dep"]);
    validateManifest(JSON.stringify(a), JSON.stringify({ ...a, dependencies: { dep: "1.0.1" } }), names);
    expect(() => validateManifest(JSON.stringify(a), "{}", names)).toThrow();
  });
  it("requires tests, CI, an eligible update and authority", async () => {
    const ok = {
      changes: [{ from: "1.0.0", to: "1.1.0" }],
      security: true,
      tests: true,
      checks: true,
      ci: true,
      approved: false,
    };
    const profile = { merge: "green", autonomy: "production" } as PanelProfile;
    expect(eligible(profile, ok)).toBe(true);
    for (const change of [
      { checks: false },
      { tests: false },
      { ci: false },
      { security: false },
      { changes: [{ from: "1.0.0", to: "2.0.0" }] },
    ])
      expect(eligible(profile, { ...ok, ...change })).toBe(false);
    expect(eligible({ ...profile, autonomy: "named_approval" }, ok)).toBe(false);
    expect(eligible({ ...profile, merge: "never" }, { ...ok, approved: true })).toBe(false);
    const api = vi.fn(async (path: string, method?: string, body?: unknown) => {
      if (method === "PUT") {
        expect(body).toEqual({ sha: head });
        return { merged: true };
      }
      if (path.includes("check-runs"))
        return {
          total_count: 1,
          check_runs: [{ head_sha: head, status: "completed", conclusion: "success" }],
        };
      if (path.includes("status")) return { state: "pending", total_count: 0, sha: head };
      return {
        merged: false,
        draft: false,
        head: { sha: head, ref: branch, repo: { full_name: repository } },
        base: { sha: commit, ref: "main" },
        state: "open",
        mergeable_state: "clean",
      };
    });
    expect(
      await mergeGreen(api, {
        ...p,
        id: 1,
        baseSha: commit,
        provider: "github",
        head,
        state: "open",
        updatedAt: "",
      }),
    ).toBe("merged");
  });
  it("restricts grants to the project administrator session, never returns credentials and cascades revocation", async () => {
    const c = await createTestContext();
    try {
      const admin = await setupAdmin(c.app),
        path = "/api/v1/projects/shop/publication";
      await call(c.app, "/api/v1/projects", {
        cookie: admin,
        method: "POST",
        origin: TEST_ORIGIN,
        body: { name: "shop" },
      });
      const member = await signInMember(c.app, admin, "user@example.org", [
        { project: "shop", role: "maintainer" },
      ]);
      const expiresAt = new Date(c.deps.now() + 86400000).toISOString();
      const source = track(c.deps, "shop", {
        provider: "github",
        repository,
        branch: "main",
        role: "production",
        roots: [{ directory: ".", manager: "npm" }],
        expiresAt,
      });
      const readOnly = track(c.deps, "shop", {
        provider: "gitlab",
        repository,
        branch: "main",
        role: "production",
        roots: [{ directory: ".", manager: "npm" }],
        expiresAt,
      });
      for (const kind of ["github-installation", "bitbucket-repository", "bitbucket-account"]) {
        const response = await call(c.app, path, {
          cookie: admin,
          method: "PUT",
          origin: TEST_ORIGIN,
          body: {
            ...grant,
            kind,
            ...(kind === "bitbucket-account" ? { username: "sample" } : {}),
            sourceId: readOnly.id,
            credential: "fixture",
            expiresAt,
          },
        });
        expect(response.status).toBe(400);
      }
      expect(c.deps.db.select().from(publicationGrants).all()).toHaveLength(0);
      const give = (cookie: string) =>
        call(c.app, path, {
          cookie,
          method: "PUT",
          origin: TEST_ORIGIN,
          body: { ...grant, sourceId: source.id, credential: "sensitive-value", expiresAt },
        });
      expect((await give(member)).status).toBe(403);
      const result = await give(admin);
      expect(result.status).toBe(200);
      expect(JSON.stringify(result.body)).not.toContain("sensitive-value");
      expect(JSON.stringify(c.deps.db.select().from(publicationGrants).all())).not.toContain(
        "sensitive-value",
      );
      untrack(c.deps, "shop", source.id);
      expect(c.deps.db.select().from(publicationGrants).all()).toHaveLength(0);
    } finally {
      await c.close();
    }
  });
});
