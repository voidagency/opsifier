import { randomUUID } from "node:crypto";
import { reviewReport, reviewRow } from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { services } from "../../core/db/schema";
import { signInMember } from "../../testing/harness";
import { documentOf } from "../project-profile/routes";
import { reviewFixture } from "./review-fixture";

it("resolves two homonyms only with stable data, previews without writes and checks every confirmed diff", async () => {
  const { c, post, input, row, admin } = await reviewFixture();
  try {
    const run = vi.spyOn(c.deps.actions, "enqueue");
    const { serviceId, ...generic } = row;
    const report = reviewReport.parse(
      (
        await post({
          ...input,
          rows: [...input.rows, { ...generic, ref: "three" }, { ...generic, ref: "four", branch: "absent" }],
        })
      ).body,
    );
    expect(report.rows.map((r) => r.state)).toEqual(["incomplete", "verified", "ambiguous", "absent"]);
    const first = report.rows[0];
    expect(first).toMatchObject({
      project: "shop",
      serviceId,
      canExecute: false,
      proposal: { addTrackerProject: "store" },
      missing: ["tracker_project"],
    });
    expect(documentOf(c.deps, "shop").profile?.trackerProjects).toEqual([]);
    const member = await signInMember(c.app, admin, "reader@example.org", [
      { project: "shop", role: "maintainer" },
    ]);
    const patch = { row, confirm: first?.proposal?.confirm, expiresAt: first?.expiresAt };
    const apply = (body: unknown, cookie = admin) => post(body, cookie, "link");
    expect((await post(input, member)).status).toBe(403);
    expect((await apply(patch, member)).status).toBe(403);
    expect((await apply({ ...patch, row: { ...row, trackerProject: "different" } })).status).toBe(409);
    expect((await post({ ...input, approve: true })).status).toBe(400);
    expect(reviewRow.parse((await apply(patch)).body)).toMatchObject({
      state: "verified",
      canExecute: false,
    });
    expect((await apply(patch)).status).toBe(409);
    expect(documentOf(c.deps, "shop").profile?.trackerProjects).toEqual(["store"]);
    expect(run).not.toHaveBeenCalled();
  } finally {
    await c.close();
  }
});
it("blocks missing metadata and rules, expired confirmations, and a replacement under the same name", async () => {
  const { c, post, input, row, write, admin } = await reviewFixture();
  try {
    const get = async () => reviewReport.parse((await post(input)).body).rows[0];
    const item = await get();
    const patch = { row, confirm: item?.proposal?.confirm, expiresAt: item?.expiresAt };
    c.advance(300001);
    expect((await post(patch, admin, "link")).status).toBe(409);
    write("preview", {});
    write("rules", {});
    expect(await get()).toMatchObject({
      state: "incomplete",
      preparation: { state: "blocked", reason: "metadata_unavailable" },
      missing: expect.arrayContaining(["environment_rules", "metadata_unavailable"]),
    });
    const fresh = await get();
    c.deps.db.update(services).set({ id: randomUUID() }).where(eq(services.projectName, "shop")).run();
    expect(
      (
        await post(
          { ...patch, confirm: fresh?.proposal?.confirm, expiresAt: fresh?.expiresAt },
          admin,
          "link",
        )
      ).status,
    ).toBe(409);
    expect(await get()).toMatchObject({ state: "absent", canExecute: false });
  } finally {
    await c.close();
  }
});
