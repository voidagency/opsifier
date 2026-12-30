import { describe, expect, it } from "vitest";
import { REGISTRY_PATHS } from "../../services/compile/registry/route";
import { digestOf, type Fetch, RegistryError, type RegistryFailure, RegistrySession } from "./client";
import { SimulatedRegistries, type SimulatedRegistry } from "./simulated";

const ADDRESS = "registry.example.com";
const REPOSITORY = "team/app";
const account = { address: ADDRESS, username: "builder", password: "s3cret-word" };

interface Setup {
  registries: SimulatedRegistries;
  registry: SimulatedRegistry;
  session: RegistrySession;
  /** Every request as it left, to see what was shown to whom. */
  sent: Array<{ url: string; init: RequestInit }>;
}

function setup(change: Partial<typeof account> = {}): Setup {
  const registries = new SimulatedRegistries();
  const registry = registries.at(change.address ?? ADDRESS);
  registry.accounts = new Map([[account.username, account.password]]);
  const sent: Setup["sent"] = [];
  const fetch: Fetch = (url, init) => {
    sent.push({ url, init });
    return registries.fetch(url, init);
  };
  return { registries, registry, sent, session: new RegistrySession({ ...account, ...change }, fetch) };
}

const authorizationOf = ({ init }: { init: RequestInit }) => new Headers(init.headers).get("authorization");

async function failureOf(work: Promise<unknown>): Promise<[RegistryFailure, string]> {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(RegistryError);
  return [(error as RegistryError).kind, (error as RegistryError).message];
}

describe("signing in", () => {
  it("shows the password only where the registry has it traded for a pass", async () => {
    const { session, sent, registry } = setup();
    await session.signIn();
    expect(sent.map(({ url }) => url)).toEqual([
      `https://${ADDRESS}/v2/`,
      `https://auth.${ADDRESS}/token?service=${ADDRESS}`,
      `https://${ADDRESS}/v2/`,
    ]);
    expect(sent.map(authorizationOf)).toEqual([
      null,
      `Basic ${Buffer.from("builder:s3cret-word").toString("base64")}`,
      "Bearer pass-1",
    ]);
    expect(registry.passwordsSeen).toEqual({ registry: 0, passes: 1 });
  });

  it("shows it to the registry itself when that is what it asks", async () => {
    const { session, registry } = setup();
    registry.scheme = "basic";
    await session.signIn();
    expect(registry.passwordsSeen).toEqual({ registry: 1, passes: 0 });
  });

  it("reaches Docker Hub where it answers, under the name everybody gives it", async () => {
    const { session, sent } = setup({ address: "docker.io" });
    await session.signIn();
    expect(sent[0]?.url).toBe("https://registry-1.docker.io/v2/");
  });

  it("never sends the password over a connection anybody could read", async () => {
    const { session, sent, registry } = setup();
    registry.realm = `http://auth.${ADDRESS}/token`;
    const [kind] = await failureOf(session.signIn());
    expect(kind).toBe("refused");
    expect(sent.map(authorizationOf)).toEqual([null]);
  });

  it("follows nobody to another address", async () => {
    const { session, sent } = setup();
    await session.signIn();
    expect(sent.every(({ init }) => init.redirect === "error")).toBe(true);
  });

  it.each(["bearer", "basic"] as const)("tells a refused account (%s)", async (scheme) => {
    const { session, registry } = setup({ password: "another" });
    registry.scheme = scheme;
    const [kind, message] = await failureOf(session.signIn());
    expect(kind).toBe("access");
    expect(message).not.toContain("another");
  });

  it("tells an address where something else answers", async () => {
    const { session, registry } = setup();
    registry.handler = () => new Response("<h1>Welcome</h1>", { status: 404 });
    expect(await failureOf(session.signIn())).toEqual(["refused", `There is no registry at ${ADDRESS}.`]);
  });
});

describe("what a registry fails at", () => {
  it.each([
    [429, "silent"],
    [503, "silent"],
    [403, "access"],
    [400, "refused"],
  ] as const)("reads %i as %s", async (status, kind) => {
    const { session, registry } = setup();
    registry.handler = () =>
      Response.json({ errors: [{ code: "X", message: "Come back\nlater" }] }, { status });
    const [found, message] = await failureOf(session.read(REPOSITORY, "main"));
    expect(found).toBe(kind);
    expect(message).toContain("Come back later");
  });

  it("tells one that does not answer, with why", async () => {
    const session = new RegistrySession(account, async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    });
    expect(await failureOf(session.signIn())).toEqual([
      "silent",
      `${ADDRESS} did not answer (ECONNREFUSED).`,
    ]);
  });

  it("does not take a cancelled call for a silent registry", async () => {
    const controller = new AbortController();
    const session = new RegistrySession(
      account,
      async () => {
        controller.abort(new Error("Cancelled."));
        throw new Error("aborted");
      },
      controller.signal,
    );
    await expect(session.signIn()).rejects.toThrow("Cancelled.");
  });

  it("asks for a new pass when the first has run out", async () => {
    const { session, registry } = setup();
    registry.name(REPOSITORY, "main", registry.push(REPOSITORY, { layers: [10] }));
    await session.resolve(REPOSITORY, "main");
    registry.expirePasses();
    expect(await session.resolve(REPOSITORY, "main")).not.toBeNull();
    expect(registry.passwordsSeen.passes).toBe(2);
  });
});

describe("asking without an account", () => {
  it("reads what anybody may, and nothing else", async () => {
    const { registries, registry } = setup();
    const digest = registry.push(REPOSITORY, { layers: [10] });
    const hidden = registry.push("team/private", { layers: [20] });
    registry.open.add(REPOSITORY);
    const session = new RegistrySession({ address: ADDRESS }, registries.fetch);
    expect(await session.resolve(REPOSITORY, digest)).toBe(digest);
    expect((await failureOf(session.resolve("team/private", hidden)))[0]).toBe("access");
    registry.scheme = "basic";
    const other = new RegistrySession({ address: ADDRESS }, registries.fetch);
    expect((await failureOf(other.resolve(REPOSITORY, digest)))[0]).toBe("access");
    expect(registry.passwordsSeen).toEqual({ registry: 0, passes: 0 });
  });
});

describe("reading what a name leads to", () => {
  it("finds the digest, and tells a name that leads nowhere", async () => {
    const { session, registry } = setup();
    const digest = registry.push(REPOSITORY, { layers: [10, 20] });
    registry.name(REPOSITORY, "1.0.0", digest);
    expect(await session.resolve(REPOSITORY, "1.0.0")).toBe(digest);
    expect(await session.resolve(REPOSITORY, "1.0.1")).toBeNull();
    expect(await session.resolve(REPOSITORY, digest)).toBe(digest);
  });

  it("works the digest out by itself for a registry that does not say it", async () => {
    const { session, registry } = setup();
    registry.saysDigests = false;
    const digest = registry.push(REPOSITORY, { layers: [10] });
    registry.name(REPOSITORY, "main", digest);
    expect(await session.resolve(REPOSITORY, "main")).toBe(digest);
  });

  it("never takes a failure for a name that is free", async () => {
    const { session, registry } = setup();
    registry.handler = (method) => (method === "HEAD" ? new Response(null, { status: 500 }) : undefined);
    expect((await failureOf(session.resolve(REPOSITORY, "1.0.0")))[0]).toBe("silent");
  });

  it("refuses another image than the one asked for by its digest", async () => {
    const { session, registry } = setup();
    const asked = registry.push(REPOSITORY, { layers: [10] });
    registry.handler = (method) =>
      method === "GET"
        ? new Response("{}", { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } })
        : undefined;
    expect((await failureOf(session.read(REPOSITORY, asked)))[0]).toBe("refused");
  });

  it("refuses what is no image, and what is too large to be one", async () => {
    const { session, registry } = setup();
    registry.handler = () => new Response("<html>", { headers: { "content-type": "text/html" } });
    expect((await failureOf(session.read(REPOSITORY, "main")))[0]).toBe("refused");
    registry.handler = () =>
      new Response(Buffer.alloc(5 * 1024 * 1024), {
        headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
      });
    expect((await failureOf(session.read(REPOSITORY, "main")))[0]).toBe("refused");
  });

  it("adds up what a server downloads, for the processor asked", async () => {
    const { session, registry } = setup();
    const one = await session.read(REPOSITORY, registry.push(REPOSITORY, { layers: [100, 200] }));
    expect(one && (await session.sizeOf(REPOSITORY, one, "linux/amd64"))).toBe(1300);
    const both = await session.read(
      REPOSITORY,
      registry.pushIndex(REPOSITORY, {
        "linux/amd64": { layers: [100] },
        "linux/arm64": { layers: [500] },
      }),
    );
    expect(both && (await session.sizeOf(REPOSITORY, both, "linux/arm64"))).toBe(1500);
    expect(both && (await session.sizeOf(REPOSITORY, both, "linux/s390x"))).toBeNull();
  });
});

describe("naming an image", () => {
  it("gives a name to the very same image, without sending any of its layers", async () => {
    const { session, registry } = setup();
    const digest = registry.push(REPOSITORY, { layers: [10] });
    const manifest = await session.read(REPOSITORY, digest);
    expect(manifest?.digest).toBe(digest);
    if (manifest !== null) {
      await session.tag(REPOSITORY, "prod", manifest);
    }
    expect(registry.tags(REPOSITORY)).toEqual({ prod: digest });
    expect(digestOf(manifest?.bytes ?? Buffer.alloc(0))).toBe(digest);
    expect(registry.calls.some((call) => call.includes("blobs"))).toBe(false);
  });

  it("says so when the registry kept something else", async () => {
    const { session, registry } = setup();
    const manifest = await session.read(REPOSITORY, registry.push(REPOSITORY, { layers: [10] }));
    registry.handler = (method) =>
      method === "PUT"
        ? new Response(null, {
            status: 201,
            headers: { "docker-content-digest": `sha256:${"0".repeat(64)}` },
          })
        : undefined;
    const work = manifest === null ? Promise.resolve() : session.tag(REPOSITORY, "prod", manifest);
    expect((await failureOf(work))[0]).toBe("refused");
  });
});

describe("asking whether an account may write", () => {
  it("opens a transfer and takes it back", async () => {
    const { session, registry } = setup();
    await session.checkWrite(REPOSITORY);
    const calls = registry.calls.filter((call) => !call.startsWith("GET"));
    expect(calls.at(-2)).toBe(`POST ${REPOSITORY}/blobs/uploads/`);
    expect(calls.at(-1)).toMatch(new RegExp(`^DELETE ${REPOSITORY}/blobs/uploads/session-`));
    expect(registry.tags(REPOSITORY)).toEqual({});
  });

  it.each(["bearer", "basic"] as const)("tells one that may only read (%s)", async (scheme) => {
    const { session, registry } = setup();
    registry.scheme = scheme;
    registry.readOnly.add(REPOSITORY);
    const [kind, message] = await failureOf(session.checkWrite(REPOSITORY));
    expect(kind).toBe("access");
    expect(message).toContain(REPOSITORY);
  });

  it("tells a registry where the repository has to be made first", async () => {
    const { session, registry } = setup();
    registry.handler = (method) =>
      method === "POST" ? Response.json({ errors: [{ code: "NAME_UNKNOWN" }] }, { status: 404 }) : undefined;
    expect(await failureOf(session.checkWrite(REPOSITORY))).toEqual([
      "access",
      `${ADDRESS} has no repository named ${REPOSITORY}.`,
    ]);
  });

  it("does not follow the transfer to another address", async () => {
    const { session, registry, sent } = setup();
    registry.handler = (method) =>
      method === "POST"
        ? new Response(null, { status: 202, headers: { location: "https://elsewhere.example/upload" } })
        : undefined;
    await session.checkWrite(REPOSITORY);
    expect(sent.some(({ url }) => url.includes("elsewhere"))).toBe(false);
  });
});

describe("a registry this panel runs", () => {
  it("is asked for nothing that its own route would stop", async () => {
    const { session, registry, sent } = setup();
    registry.scheme = "basic";
    await session.signIn();
    await session.checkWrite(REPOSITORY);
    const manifest = await session.read(REPOSITORY, registry.push(REPOSITORY, { layers: [10] }));
    if (manifest !== null) {
      await session.tag(REPOSITORY, "1.0.0", manifest);
    }
    expect(await session.resolve(REPOSITORY, "1.0.0")).toBe(manifest?.digest);

    const route = new RegExp(REGISTRY_PATHS);
    const asked = sent.map(({ url }) => new URL(url).pathname);
    expect(asked.length).toBeGreaterThan(5);
    expect(asked.filter((path) => !route.test(path))).toEqual([]);
  });
});
