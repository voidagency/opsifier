import { createHmac } from "node:crypto";
import type { ImageBuildPage, ImageSettings, IssuedImageSignal } from "@opsifier/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call } from "../../testing/harness";
import { until } from "../../testing/nodes";
import { type Closing, IMAGE, type ImagePanel, openWithImage, PROJECT, refusalOf } from "./testing";

// Each test starts a panel or two, which a busy machine takes its time over.
vi.setConfig({ testTimeout: 20_000 });

/** How a Git host tells of a push, and how little it can do. */

const BASE = `projects/${PROJECT}/images/${IMAGE}`;
const closing: Closing = [];
const open = async (...args: Parameters<typeof openWithImage>) => {
  const panel = await openWithImage(...args);
  closing.push(() => panel.context.close());
  return panel;
};

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) {
    await close();
  }
});

const issue = (panel: ImagePanel) => panel.ask<IssuedImageSignal>(`${BASE}/signal`, { method: "POST" });
const settingsOf = (panel: ImagePanel) => panel.ask<ImageSettings>(`${BASE}/settings`);

interface Sent {
  secret: string;
  body?: object | string;
  event?: string | null;
  under?: string;
}

/** What a Git host sends, with nothing of a session or a key. */
function deliver(
  panel: ImagePanel,
  path: string,
  { secret, body = {}, event = "push", under = "x-hub-signature-256" }: Sent,
) {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  return call<{ looking: boolean }>(panel.app, path, {
    method: "POST",
    rawBody,
    headers: {
      "content-type": "application/json",
      [under]: `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
      ...(event === null ? {} : { "x-github-event": event }),
    },
  });
}

/** The builds of the image, once there are that many and they are done. */
const builds = async (panel: ImagePanel, count: number) => {
  const { items } = await until(
    () => panel.ask<ImageBuildPage>(`${BASE}/builds`),
    (page) => page.items.length >= count && page.items.every(({ finishedAt }) => finishedAt !== null),
  );
  return items;
};

describe("a signal put on the Git host by hand", () => {
  it("has the panel look at once, and says who pushed", async () => {
    const panel = await open();
    await panel.looksLater();
    const { signal, secret, refusal } = await issue(panel);
    expect(signal).toMatchObject({ managed: false, paused: false });
    expect([secret, refusal]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), null]);
    expect(JSON.stringify(await settingsOf(panel))).not.toContain(secret);

    const main = panel.push("branch", "main");
    panel.push("tag", "v1.2.0");
    const answer = await deliver(panel, signal.path, {
      secret: secret ?? "",
      body: { ref: "refs/heads/main", after: main, sender: { login: "octocat" } },
    });
    expect([answer.status, answer.body]).toEqual([202, { looking: true }]);
    const [branch, tag] = await builds(panel, 2);
    expect(branch).toMatchObject({ ref: { name: "main" }, trigger: "push", origin: "webhook" });
    // Found on the way: nobody said that it was pushed.
    expect(tag).toMatchObject({ ref: { name: "v1.2.0" }, trigger: "watch" });
    expect(await panel.ask(`actions/${branch?.actionId}`)).toMatchObject({
      origin: "webhook",
      originDetail: "Push by octocat",
    });

    // What the signal has seen, the regular look finds nothing new in.
    await panel.looksLater(5);
    expect((await builds(panel, 2)).length).toBe(2);
  });

  it("is heard signed under either name, and whatever its words are", async () => {
    const panel = await open();
    await panel.looksLater();
    const { signal, secret } = await issue(panel);
    panel.push("branch", "main");
    const answer = await deliver(panel, signal.path, {
      secret: secret ?? "",
      body: "not even JSON",
      event: null,
      under: "x-hub-signature",
    });
    expect(answer.status).toBe(202);
    expect((await builds(panel, 1))[0]).toMatchObject({ trigger: "push", origin: "webhook" });
  });

  it("does nothing without its secret, nor for anything but a push", async () => {
    const panel = await open();
    await panel.looksLater();
    const { signal, secret } = await issue(panel);
    panel.push("branch", "main");
    const forged = await refusalOf(deliver(panel, signal.path, { secret: "a guess" }));
    expect(forged).toEqual({ status: 401, code: "invalid_signature" });
    const unsigned = await refusalOf(call(panel.app, signal.path, { method: "POST", rawBody: "{}" }));
    expect(unsigned).toEqual({ status: 401, code: "invalid_signature" });
    const nowhere = await refusalOf(deliver(panel, `${signal.path}0`, { secret: secret ?? "" }));
    expect(nowhere).toEqual({ status: 404, code: "not_found" });
    const ping = await deliver(panel, signal.path, { secret: secret ?? "", event: "ping" });
    expect([ping.status, ping.body]).toEqual([202, { looking: false }]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await panel.ask<ImageBuildPage>(`${BASE}/builds`)).items).toEqual([]);
  });

  it("is enough for an image that doesn't look by itself, from the first push on", async () => {
    const panel = await open({ watch: false });
    await panel.looksLater();
    expect((await panel.list()).items[0]).toMatchObject({ followed: false, watchedAt: null });
    const { signal, secret } = await issue(panel);
    expect((await panel.list()).items[0]).toMatchObject({ watch: false, followed: true });
    // What was there is read once, and never again without being told.
    await panel.looksLater();
    const pushed = panel.push("tag", "v1.2.0");
    await panel.looksLater(60);
    expect((await panel.ask<ImageBuildPage>(`${BASE}/builds`)).items).toEqual([]);
    await deliver(panel, signal.path, { secret: secret ?? "", body: { ref: "refs/tags/v1.2.0" } });
    expect((await builds(panel, 1))[0]).toMatchObject({ commit: pushed, status: "succeeded" });
  });

  it("is refused once the image comes from another repository, until it is made again", async () => {
    const panel = await open();
    const { signal, secret } = await issue(panel);
    const { targets, rules } = await settingsOf(panel);
    await panel.ask(BASE, {
      method: "PUT",
      body: {
        source: { type: "github", repository: "acme/store" },
        targets: targets.map(({ destination, repository }) => ({ destination: destination.id, repository })),
        rules: rules.map(({ arguments: _, ...rule }) => rule),
      },
    });
    expect((await settingsOf(panel)).signal).toMatchObject({ paused: true });
    expect(await refusalOf(deliver(panel, signal.path, { secret: secret ?? "" }))).toEqual({
      status: 409,
      code: "signal_paused",
    });
    const again = await issue(panel);
    expect(again.signal).toMatchObject({ path: signal.path, paused: false });
    expect((await deliver(panel, signal.path, { secret: again.secret ?? "" })).status).toBe(202);
    expect((await deliver(panel, signal.path, { secret: secret ?? "" })).status).toBe(401);
  });
});

describe("a signal the panel puts on GitHub", () => {
  it("is given its secret without anybody seeing it, and taken off with the image", async () => {
    const panel = await open();
    panel.connectGithub();
    const { signal, secret, refusal } = await issue(panel);
    expect([signal.managed, secret, refusal]).toEqual([true, null, null]);
    const [[id, hook] = []] = [...panel.images.hooks];
    expect(hook).toMatchObject({ repository: "acme/shop" });
    expect(new URL(hook?.url ?? "").pathname).toBe(signal.path);
    expect((await deliver(panel, signal.path, { secret: hook?.secret ?? "" })).status).toBe(202);

    // Made again, it is the same one with another secret.
    await issue(panel);
    expect([...panel.images.hooks.keys()]).toEqual([id]);
    expect((await deliver(panel, signal.path, { secret: hook?.secret ?? "" })).status).toBe(401);

    // Deleted there by somebody, it is put back.
    panel.images.hooks.clear();
    expect((await issue(panel)).signal.managed).toBe(true);
    expect(panel.images.hooks.size).toBe(1);

    await panel.ask(BASE, { method: "DELETE", body: { confirm: IMAGE } });
    await until(
      () => panel.images.hooks.size,
      (left) => left === 0,
    );
  });

  it("goes with the repository it was made for", async () => {
    const panel = await open();
    panel.connectGithub();
    await issue(panel);
    const { targets } = await settingsOf(panel);
    await panel.ask(BASE, {
      method: "PUT",
      body: {
        source: { type: "github", repository: "acme/store" },
        targets: targets.map(({ destination, repository }) => ({ destination: destination.id, repository })),
      },
    });
    expect((await settingsOf(panel)).signal).toBeNull();
    await until(
      () => panel.images.hooks.size,
      (left) => left === 0,
    );
  });

  it("is left to a person when the account may only read, and nothing is wrong then", async () => {
    const panel = await open();
    panel.connectGithub();
    panel.images.hooksRefused = "Resource not accessible by personal access token";
    await panel.looksLater();
    // Without any signal, the regular look does it all.
    panel.push("tag", "v1.2.0");
    await panel.looksLater(5);
    expect((await builds(panel, 1))[0]).toMatchObject({ status: "succeeded" });

    const { signal, secret, refusal } = await issue(panel);
    expect([signal.managed, refusal]).toEqual([false, "Resource not accessible by personal access token"]);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(await panel.list()).toMatchObject({
      troubles: [],
      items: [{ repositoryProblem: null, troubles: [], followed: true }],
    });

    const { signal: gone } = await panel.ask<ImageSettings>(`${BASE}/signal`, { method: "DELETE" });
    expect(gone).toBeNull();
    expect(await refusalOf(panel.call(`${BASE}/signal`, { method: "DELETE" }))).toEqual({
      status: 404,
      code: "not_found",
    });
  });
});
