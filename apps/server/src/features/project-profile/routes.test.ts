import { panelProfile, projectManifest } from "@opsifier/contract";
import { describe, expect, it, vi } from "vitest";
import { call, createTestContext, setupAdmin, signInMember, TEST_ORIGIN } from "../../testing/harness";
import { track, untrack } from "../dependency-watch/service";
import { documentOf, refreshManifest } from "./routes";

const roots = [{ directory: ".", manager: "npm" as const }];
const manifest = {
  version: 1,
  roots,
  tests: ["npm test"],
  checks: { pages: [{ path: "/" }] },
  build: { kind: "docker", dockerfile: "Dockerfile", tag: "release-{sha}" },
  minimum: [{ name: "next", version: "15.2.4" }],
};
const profile = {
  autonomy: "paused",
  decidedOn: "2025-01-01",
  decisionSource: "Change 123",
  approvers: { role: "admin", userIds: [] },
  windows: [],
  blackouts: [],
  targets: [
    { role: "staging", origin: "https://example.org", hosting: "customer", accessRef: "staging-vpn" },
  ],
  branches: ["branch1"],
  trackerProjects: ["store"],
  supervisor: "Operations",
  host: "Host",
  cdn: null,
  hazards: ["single_deployment"],
};
describe("project profiles", () => {
  it("rejects missing fields, unknown choices, credentials and repository escalation", () => {
    expect(panelProfile.parse(profile).merge).toBe("green");
    expect(projectManifest.safeParse(manifest).success).toBe(true);
    for (const change of [
      { supervisor: undefined },
      { hazards: ["unknown"] },
      { autonomy: "named_approval" },
      { decisionSource: "password=example" },
      { host: "https://name:value@example.org" },
    ])
      expect(panelProfile.safeParse({ ...profile, ...change }).success).toBe(false);
    for (const change of [
      { autonomy: "production" },
      { tests: ["npm test --token=value"] },
      { checks: { pages: [] } },
      { build: { kind: "docker", dockerfile: "../other", tag: "foo" } },
    ])
      expect(projectManifest.safeParse({ ...manifest, ...change }).success).toBe(false);
  });
  it.each([true, false])("ignores an older validation finishing late (valid %s)", async (valid) => {
    const c = await createTestContext();
    try {
      const admin = await setupAdmin(c.app);
      await call(c.app, "/api/v1/projects", {
        cookie: admin,
        method: "POST",
        origin: TEST_ORIGIN,
        body: { name: "shop" },
      });
      const branch = track(c.deps, "shop", {
        provider: "github",
        repository: "org/shop",
        branch: "main",
        role: "production",
        roots,
        expiresAt: new Date(c.deps.now() + 86400000).toISOString(),
      });
      let release = () => {};
      const pause = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stale = refreshManifest(c.deps, "shop", branch.id, undefined, async (url) => {
        await pause;
        return Response.json(
          String(url).includes("/branches/") ? { commit: { sha: "a".repeat(40) } } : valid ? manifest : {},
        );
      }).catch(() => undefined);
      const fresh = await refreshManifest(c.deps, "shop", branch.id, undefined, async (url) =>
        Response.json(String(url).includes("/branches/") ? { commit: { sha: "b".repeat(40) } } : manifest),
      );
      release();
      await stale;
      expect(documentOf(c.deps, "shop").manifests).toEqual([fresh]);
    } finally {
      await c.close();
    }
  });
  it("keeps authority in the panel and revokes linked data", async () => {
    const c = await createTestContext();
    try {
      const admin = await setupAdmin(c.app);
      const path = "/api/v1/projects/shop/profile";
      await call(c.app, "/api/v1/projects", {
        cookie: admin,
        method: "POST",
        origin: TEST_ORIGIN,
        body: { name: "shop" },
      });
      const member = await signInMember(c.app, admin, "operator@example.org", [
        { project: "shop", role: "maintainer" },
      ]);
      const branch = track(c.deps, "shop", {
        provider: "github",
        repository: "org/shop",
        branch: "main",
        role: "production",
        roots,
        expiresAt: new Date(c.deps.now() + 86400000).toISOString(),
      });
      const save = (cookie: string, id: string) =>
        call(c.app, path, {
          cookie,
          origin: TEST_ORIGIN,
          method: "PUT",
          body: { ...profile, branches: [id] },
        });
      expect((await save(member, branch.id)).status).toBe(403);
      expect((await call(c.app, path, { cookie: member })).status).toBe(403);
      expect((await save(admin, "another")).status).toBe(404);
      expect((await save(admin, branch.id)).status).toBe(200);
      const hash = "a".repeat(40);
      const request = vi.fn(async (url: Parameters<typeof fetch>[0]) =>
        Response.json(String(url).includes("/branches/") ? { commit: { sha: hash } } : manifest),
      );
      await refreshManifest(c.deps, "shop", branch.id, undefined, request);
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1]?.[0]).toBe(
        `https://api.github.com/repos/org/shop/contents/.opsifier.yml?ref=${hash}`,
      );
      expect(documentOf(c.deps, "shop")).toMatchObject({
        profile: { autonomy: "paused" },
        missing: [],
        manifests: [{ commit: hash }],
      });
      await expect(
        refreshManifest(c.deps, "shop", branch.id, undefined, async () =>
          Response.json({ autonomy: "production" }),
        ),
      ).rejects.toThrow();
      expect(documentOf(c.deps, "shop").manifests).toEqual([]);
      await refreshManifest(c.deps, "shop", branch.id, undefined, request);
      untrack(c.deps, "shop", branch.id);
      const result = documentOf(c.deps, "shop");
      expect(result.manifests).toEqual([]);
      expect(result.missing).toContain(`branches.${branch.id}`);
    } finally {
      await c.close();
    }
  });
});
