import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  panelProfile,
  projectManifest,
  reviewRequest,
  type TargetQuery,
  trackBranchRequest,
} from "@opsifier/contract";
import { parseProfileFile } from "@opsifier/contract/profile-files";
import { projectManifests, services } from "../../core/db/schema";
import { call, TEST_ORIGIN } from "../../testing/harness";
import { track } from "../dependency-watch/service";
import { saveProfile } from "../project-profile/routes";
import { requireProject } from "../services/service";
import { fixture } from "./fixtures";

const docs = join(import.meta.dirname, "../../../../../docs");
export const example = (name: string) =>
  JSON.parse(readFileSync(join(docs, "examples/review", name + ".json"), "utf8"));
export async function reviewFixture() {
  const f = await fixture();
  const { c, admin, iso, meta } = f;
  const post = (body: unknown, cookie = admin, route = "review") =>
    call(c.app, "/api/v1/maintenance/" + route, { method: "POST", cookie, origin: TEST_ORIGIN, body });
  await call(c.app, "/api/v1/projects", {
    method: "POST",
    cookie: admin,
    origin: TEST_ORIGIN,
    body: { name: "studio" },
  });
  const guide = readFileSync(join(docs, "COMMUNITY.md"), "utf8");
  const [yaml = "", repo = "", policy = ""] = [...guide.matchAll(/^```(json|yaml)\n([\s\S]*?)^```/gm)].map(
    (m) => m[2] ?? "",
  );
  const input = reviewRequest.parse(example("targets"));
  if (input.op !== "targets") throw Error();
  const [row, other] = input.rows;
  if (!row || !other) throw Error();
  function add(project: string, target: TargetQuery) {
    const d = c.deps;
    const created = requireProject(d, project).createdAt;
    const branch = track(d, project, {
      ...trackBranchRequest.parse(JSON.parse(repo)),
      expiresAt: iso(86400000),
    });
    const profile = panelProfile.parse(parseProfileFile(policy.replaceAll("BRANCH_ID", branch.id)));
    saveProfile(d, project, {
      ...profile,
      decidedOn: iso().slice(0, 10),
      trackerProjects: project === "shop" ? [] : [target.trackerProject],
    });
    d.db
      .insert(projectManifests)
      .values({
        sourceId: branch.id,
        validated: {
          id: branch.id,
          commit: "a".repeat(40),
          manifest: projectManifest.parse(parseProfileFile(yaml)),
        },
      })
      .run();
    d.db
      .insert(services)
      .values({
        projectName: project,
        id: target.serviceId,
        name: target.service,
        type: "app",
        spec: {},
        createdAt: created,
        updatedAt: created,
      })
      .run();
    const projectCreatedAt = created.toISOString();
    const put = (name: string, value: unknown) =>
      writeFileSync(join(c.dataDir, "maintenance", project + "." + name + ".json"), JSON.stringify(value));
    put("bindings", {
      projectCreatedAt,
      observedAt: iso(),
      expiresAt: iso(3600000),
      links: [
        {
          sourceId: branch.id,
          serviceId: target.serviceId,
          environment: "staging",
          accessRef: "staging-web",
        },
      ],
    });
    put("preview", { ...meta, projectCreatedAt });
    const rule = {
      kind: "engine",
      ruleVersion: "v1",
      source: "primary",
      target: "live-web",
      revision: "r1",
      minimum: "8.0.0",
      family: "mysql",
      maxAgeSeconds: 600,
    };
    put("rules", {
      projectCreatedAt,
      rules: [
        { ...rule, id: "live", environment: "production" },
        { ...rule, id: "stage", environment: "staging", target: "staging-web" },
      ],
    });
    return branch.id;
  }
  const sourceId = add("shop", row);
  add("studio", other);
  return { ...f, row, other, input, sourceId, post };
}
