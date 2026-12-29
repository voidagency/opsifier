import { systemLogsTopic } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import { FakeDriver } from "../../core/docker";
import { visitLogEnv } from "../../core/proxy/access-log";
import { createPanelLogsProvider } from "./runtime";

const logger = {
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  info: () => undefined,
};

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("It never happened");
}

describe("the proxy's live logs", () => {
  const VISIT =
    '{"ClientHost":"203.0.113.7","RequestMethod":"GET","RequestPath":"/a","StartUTC":"2026-12-27T14:54:51Z"}';

  /** What the panel shows of the log of a proxy with these settings, once `last` is part of it. */
  async function shown(env: Record<string, string>, last: string): Promise<string> {
    const docker = new FakeDriver({ tickMs: 1 });
    const id = await docker.createPlainContainer({
      name: PROXY_CONTAINER,
      image: "traefik:3",
      env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
      labels: {},
      binds: [],
      ports: [80, 443],
      networks: ["opsifier"],
      stopTimeoutSeconds: 3,
    });
    await docker.startContainer(id);
    docker.writeContainerLog(id, "Configuration loaded from environment variables");
    docker.writeContainerLog(id, VISIT);
    const published: unknown[] = [];
    const provider = createPanelLogsProvider({ docker, logger: logger as never });
    expect(provider.matches(systemLogsTopic("proxy"))).toBe(true);
    const feed = provider.open(systemLogsTopic("proxy"), {
      publish: (payload) => published.push(payload),
      pressure: () => 0,
    });
    try {
      await until(() => JSON.stringify(published).includes(JSON.stringify(last).slice(1, -1)));
      return JSON.stringify(published);
    } finally {
      feed.close();
    }
  }

  it("come from its container, with its visits as people read them", async () => {
    const all = await shown(visitLogEnv([]), "203.0.113.7 - - [27/Dec/2026:14:54:51 +0000]");
    expect(all).toContain("Configuration loaded from environment variables");
    expect(all).not.toContain("ClientHost");
  });

  it("stay as they are for an owner who chose what the proxy writes", async () => {
    await shown(visitLogEnv(["TRAEFIK_ACCESSLOG_FIELDS_NAMES_REQUESTHOST"]), VISIT);
  });
});
