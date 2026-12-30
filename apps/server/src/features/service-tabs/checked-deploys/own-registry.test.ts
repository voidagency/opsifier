import type { CheckedDeploysDocument } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fill, type SharingTests, sharing, watchPulls } from "../../registry/projects/testing";
import { workingOn } from "../../registry/projects/testing-apps";
import { PROJECT, REGISTRY, type RegistryTestContext, setupRegistryTests } from "../../registry/testing";
import { findService } from "../../services/repo";

const IMAGES = `${PROJECT}/${REGISTRY}`;
const SITE = "images.example.com/team/site";
const CHECKS = "/projects/site/services/web/checked-deploys";

let test: RegistryTestContext;
let admin: SharingTests;

const { send, running, answerOn } = workingOn(() => test);
const check = (tag: string) => test.run(CHECKS, "POST", { tag });
const newest = async () => (await send<CheckedDeploysDocument>("GET", CHECKS)).body.items[0];
const savedImage = () => {
  const source = findService(test.context.deps.db, "site", "web")?.spec.source;
  return source?.type === "image" ? source.image : null;
};

beforeEach(async () => {
  test = await setupRegistryTests();
  admin = sharing(send);
  await test.deployRegistry();
  await answerOn("images.example.com");
  fill(test.zot(), test.context.deps.now(), "team/site", "1.0", "1.1", "broken");
  await send("POST", "/projects", { name: "site" });
  await admin.open(IMAGES, "site", "team/*");
  await running("site/web", `${SITE}:1.0`);
});

afterEach(() => test.close());

describe("a checked deployment of an image of this panel's own registry", () => {
  it("takes the tag it was asked for with no password typed, and goes back without the registry", async () => {
    const pulls = watchPulls(test.context.docker);
    const kept = await check("1.1");
    expect(kept.status, kept.log).toBe("succeeded");
    expect(savedImage()).toBe(`${SITE}:1.1`);

    const undone = await check("broken");
    expect(undone.status).toBe("failed");
    expect(undone.error).toContain("Version 2 runs again.");
    expect(savedImage()).toBe(`${SITE}:1.1`);
    expect(await newest()).toMatchObject({ status: "reverted", reason: "worse", tag: "broken" });
    expect(pulls).toEqual([
      { image: `${SITE}:1.1`, as: "opsifier-services" },
      { image: `${SITE}:broken`, as: "opsifier-services" },
    ]);
  });

  it("changes nothing once the registry was closed to its project", async () => {
    await admin.close(IMAGES, "site");
    const refused = await check("1.1");
    expect(refused.status).toBe("failed");
    expect(savedImage()).toBe(`${SITE}:1.0`);
    expect(await newest()).toMatchObject({ status: "failed", tag: "1.1", canRevert: false });
    const swarm = await test.context.docker.inspectService("site_web");
    expect(swarm?.spec.TaskTemplate.ContainerSpec.Image).toContain("team/site");
    expect(swarm?.spec.TaskTemplate.ContainerSpec.Image).not.toContain("1.1");
  });
});
