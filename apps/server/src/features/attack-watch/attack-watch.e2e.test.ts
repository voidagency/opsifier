import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { ActionEntry, AttackWatch, RegistryAccessWithPassword, ServiceDetail } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { e2ePanel } from "../../testing/e2e-panel";

/**
 * Attacks a site behind the real proxy, because CrowdSec says nothing of a visit it can't read: it looks
 * like a quiet day. Run it against a panel in a Docker-in-Docker sandbox, on a server in production, whose
 * sites answer without a password, and where attacks aren't watched for yet:
 *
 *   OPSIFIER_E2E=1 OPSIFIER_E2E_URL=http://127.0.0.1:3403 OPSIFIER_E2E_PROXY_HTTP_PORT=28203 \
 *   OPSIFIER_E2E_EMAIL=... OPSIFIER_E2E_PASSWORD=... \
 *   bunx vitest run apps/server/src/features/attack-watch/attack-watch.e2e.test.ts
 */
const enabled = process.env.OPSIFIER_E2E === "1";
const HTTP_PORT = Number(process.env.OPSIFIER_E2E_PROXY_HTTP_PORT ?? 80);
const PROJECT = `e2e-attacks-${Date.now().toString(36)}`;
const HOST = `${PROJECT}.example.test`;
const SITE = `/projects/${PROJECT}/services/web`;
const REGISTRY_HOST = `${PROJECT}-images.example.test`;
const REGISTRY = `/projects/${PROJECT}/services/images`;
/** More pages that aren't there, one after the other, than CrowdSec lets anybody ask for. */
const NEW_LAYERS = 24;
const SECRETS = [
  ".env",
  ".git/config",
  ".aws/credentials",
  ".htpasswd",
  "db.sql",
  "config.yml.bak",
  ".env.local",
];
const SLOW = 300_000;

const { api, signIn } = e2ePanel(`${process.env.OPSIFIER_E2E_URL ?? "http://127.0.0.1:3403"}/api/v1`);

const ask = (path: string, { host = HOST, method = "GET", authorization = "" } = {}): Promise<number> =>
  new Promise((resolve, reject) => {
    const headers = { host, ...(authorization === "" ? {} : { authorization }) };
    request({ host: "127.0.0.1", port: HTTP_PORT, path, method, headers }, (reply) => {
      reply.resume();
      resolve(reply.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });

async function until<T>(read: () => Promise<T>, wanted: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + SLOW / 2;
  for (;;) {
    const value = await read();
    if (wanted(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Waited too long, last read: ${JSON.stringify(value)}`);
    }
    await sleep(2_000);
  }
}

/** A registry, and an access to send with. */
async function newRegistry(): Promise<string> {
  const made = await api<ServiceDetail>(`/projects/${PROJECT}/registries`, "POST", { name: "images" });
  await until(() => api<ActionEntry>(`/actions/${made.activeAction?.id}`), isOver);
  await api(`${REGISTRY}/domains`, "POST", { host: REGISTRY_HOST, port: 5000, https: false });
  await until(
    () => ask("/v2/", { host: REGISTRY_HOST }),
    (status) => status === 401,
  );
  const access = { name: "build", level: "push", images: ["*"] };
  const { password } = await api<RegistryAccessWithPassword>(`${REGISTRY}/registry/accesses`, "POST", access);
  return `Basic ${Buffer.from(`${access.name}:${password}`).toString("base64")}`;
}

const watched = () => api<AttackWatch>("/attack-watch?days=1");
const isOver = ({ finishedAt }: ActionEntry): boolean => finishedAt !== null;

describe.skipIf(!enabled)("attacks on a real server", () => {
  beforeAll(async () => {
    await signIn();
    await api("/projects", "POST", { name: PROJECT });
    await api(`/projects/${PROJECT}/services`, "POST", { name: "web", type: "app" });
    await api(`${SITE}/source`, "PUT", { image: "nginx:alpine-slim" });
    await api(`${SITE}/domains`, "POST", { host: HOST, path: "/", port: 80, https: false });
    await api(`${SITE}/deploy`, "POST");
    await until(
      () => ask("/"),
      (status) => status === 200,
    );
  }, SLOW);

  afterAll(async () => {
    await api(`/projects/${PROJECT}`, "DELETE", { confirm: PROJECT }).catch(() => undefined);
  }, SLOW);

  it(
    "sees one, takes no image that is sent for another, and leaves nothing behind when it is turned off",
    async () => {
      const authorization = await newRegistry();
      const on = await api<ActionEntry>("/attack-watch", "PUT", { enabled: true });
      await until(() => api<ActionEntry>(`/actions/${on.id}`), isOver);
      await until(watched, ({ state }) => state === "watching");

      // What Docker does first with a new image. An alert about it would be there before the next one.
      for (let layer = 0; layer < NEW_LAYERS; layer += 1) {
        const path = `/v2/team/site/blobs/sha256:${randomBytes(32).toString("hex")}`;
        expect(await ask(path, { host: REGISTRY_HOST, method: "HEAD", authorization })).toBe(404);
      }
      for (const path of SECRETS) {
        expect(await ask(`/${path}`)).toBe(404);
      }
      const { attackers } = await until(watched, ({ attacks }) => attacks > 0);
      expect(attackers).toMatchObject([{ kinds: ["secrets"], targets: [`${PROJECT}/web`] }]);

      const off = await api<ActionEntry>("/attack-watch", "PUT", { enabled: false });
      const ended = await until(() => api<ActionEntry>(`/actions/${off.id}`), isOver);
      expect(ended.status).toBe("succeeded");
      expect(await watched()).toMatchObject({ state: "off", attacks: 0, attackers: [] });
    },
    SLOW,
  );
});
