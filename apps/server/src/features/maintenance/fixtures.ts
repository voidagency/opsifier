import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, createTestContext, setupAdmin, TEST_ORIGIN } from "../../testing/harness";
import { requireProject } from "../services/service";
import type { Metadata } from "./preview";

export async function fixture() {
  const c = await createTestContext();
  const admin = await setupAdmin(c.app);
  await call(c.app, "/api/v1/projects", {
    method: "POST",
    cookie: admin,
    origin: TEST_ORIGIN,
    body: { name: "shop" },
  });
  const iso = (ms = 0) => new Date(c.deps.now() + ms).toISOString();
  const source = {
    id: "primary",
    active: true,
    readOnly: true,
    family: "mysql",
    version: "8.0.35",
    estimatedBytes: 4096,
  };
  const meta: Metadata = {
    projectCreatedAt: requireProject(c.deps, "shop").createdAt.toISOString(),
    revision: "r1",
    connection: "live-web",
    policy: "drupal-v1",
    exclusions: ["sessions", "media"],
    observedAt: iso(),
    expiresAt: iso(3600000),
    sources: [source, { ...source, id: "archive", active: false }],
    target: { id: "new-staging", environment: "staging", fresh: true, isolated: true, availableBytes: 40960 },
    loadAcceptable: true,
    sanitizationAvailable: true,
  };
  const folder = join(c.dataDir, "maintenance");
  mkdirSync(folder);
  function write(kind: string, value: unknown) {
    writeFileSync(join(folder, "shop." + kind + ".json"), JSON.stringify(value));
  }
  write("preview", meta);
  const request = (body: unknown, cookie = admin) =>
    call(c.app, "/api/v1/projects/shop/maintenance", { method: "POST", cookie, origin: TEST_ORIGIN, body });
  return { c, admin, iso, write, meta, request };
}
