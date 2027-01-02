import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { END, entry } from "./archive-testing";
import { DockerodeDriver } from "./dockerode";
import {
  type CopyIntoVolumeOptions,
  DockerDriverError,
  HELPER_LABEL,
  type ImageContents,
  type LogOptions,
  OtherProcessorError,
} from "./driver";

/** Answers the Docker API's HTTP over a throwaway socket. No daemon is involved. */
type Responder = (request: IncomingMessage, response: ServerResponse) => void;

let directory: string;
let server: Server;
let driver: DockerodeDriver;
let requests: string[];
let respond: Responder;

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "opsifier-api-"));
  const socketPath = join(directory, "d.sock");
  requests = [];
  respond = (_request, response) => json(response, 500, { message: "not expected" });
  server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    respond(request, response);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  driver = new DockerodeDriver({ socketPath });
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

describe("listComposeContainers", () => {
  it("reports the host paths a container binds, whether it may write there, and its volumes apart", async () => {
    respond = (_request, response) =>
      json(response, 200, [
        {
          Id: "c1",
          Names: ["/shop_stack-web-1"],
          Image: "nginx",
          State: "running",
          Status: "Up 2 seconds",
          Labels: { "com.docker.compose.project": "shop_stack", "com.docker.compose.service": "web" },
          Ports: [],
          Mounts: [
            {
              Type: "bind",
              Source: "/var/lib/opsifier/projects/shop/stack/code/data",
              Destination: "/data",
              Mode: "",
              RW: true,
              Propagation: "rprivate",
            },
            {
              Type: "volume",
              Name: "shop_stack_db",
              Source: "/var/lib/docker/volumes/shop_stack_db/_data",
              Destination: "/db",
              Driver: "local",
              Mode: "z",
              RW: true,
              Propagation: "",
            },
          ],
          NetworkSettings: { Networks: {} },
        },
      ]);

    const [container] = await driver.listComposeContainers("shop_stack");

    expect(container?.binds).toEqual([
      { source: "/var/lib/opsifier/projects/shop/stack/code/data", rw: true },
    ]);
    expect(container?.volumes).toEqual([{ name: "shop_stack_db", target: "/db" }]);
    expect(requests[0]).toMatch(/^GET \/containers\/json\?all=true&filters=/);
  });
});

describe("serviceLogs", () => {
  /** A line as Docker sends it, with the stream it was printed on before it. */
  const frame = (line: string): Buffer => {
    const text = Buffer.from(`${line}\n`);
    const header = Buffer.alloc(8);
    header.writeUInt8(1, 0);
    header.writeUInt32BE(text.length, 4);
    return Buffer.concat([header, text]);
  };
  const said: Record<string, string[]> = { first: ["one", "two"], last: ["three", "four"] };
  const read = async (options?: LogOptions): Promise<string[]> => {
    const lines: string[] = [];
    for await (const { line } of driver.serviceLogs("shop_web", options)) {
      lines.push(line);
    }
    return lines;
  };

  beforeEach(() => {
    respond = ({ url = "" }, response) => {
      const container = /^\/containers\/(\w+)\/logs/.exec(url)?.[1];
      if (url === "/services/shop_web") {
        json(response, 200, { ID: "s1", Version: { Index: 1 }, Spec: { Name: "shop_web" } });
      } else if (url.startsWith("/containers/json")) {
        json(response, 200, [
          { Id: "first", Created: 1 },
          { Id: "last", Created: 3 },
          { Id: "cleaned", Created: 2 },
        ]);
      } else if (container !== undefined && said[container] !== undefined) {
        response.end(Buffer.concat(said[container].map(frame)));
      } else if (container !== undefined) {
        json(response, 404, { message: `No such container: ${container}` });
      } else {
        response.end(frame("all of them"));
      }
    };
  });

  it("reads each container on its own, the last one made first, whatever was cleaned up meanwhile", async () => {
    expect(await read({ tail: 50, timestamps: true })).toEqual(["three", "four", "one", "two"]);

    const [, list, ...logs] = requests;
    expect(decodeURIComponent(list ?? "")).toBe(
      'GET /containers/json?all=true&filters={"label":["com.docker.swarm.service.id=s1"]}',
    );
    expect(logs.map((request) => request.split("?")[0])).toEqual([
      "GET /containers/last/logs",
      "GET /containers/cleaned/logs",
      "GET /containers/first/logs",
    ]);
    expect(logs[0]).toContain("follow=false&tail=50");
  });

  it("follows the service as a whole", async () => {
    expect(await read({ follow: true })).toEqual(["all of them"]);
    expect(requests).toEqual([expect.stringMatching(/^GET \/services\/shop_web\/logs\?.*follow=true/)]);
  });

  it("says that a service is not there", async () => {
    respond = (_request, response) => json(response, 404, { message: "service shop_web not found" });
    await expect(read()).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("pullImage", () => {
  const said =
    "no matching manifest for linux/arm64/v8.2 in the manifest list entries: no match for platform in manifest: not found";
  const plain =
    "The image shop/web:1 is not made for this server's processor (linux/arm64/v8.2). Use one that is, or run it on a server with another processor.";

  it("says in plain words that an image isn't for this processor, whichever way Docker reports it", async () => {
    respond = (_request, response) => json(response, 404, { message: said });
    await expect(driver.pullImage("shop/web:1")).rejects.toThrow(plain);

    respond = (_request, response) => json(response, 200, { error: said });
    await expect(driver.pullImage("shop/web:1")).rejects.toThrow(plain);
    await expect(driver.pullImage("shop/web:1")).rejects.toThrow(OtherProcessorError);
  });

  it("asks for the processor it is told, and for the server's own otherwise", async () => {
    respond = (_request, response) => json(response, 200, { status: "Status: Image is up to date" });
    await driver.pullImage("shop/web:1", { platform: "linux/arm64" });
    await driver.pullImage("shop/web:1");
    expect(requests).toEqual([
      "POST /images/create?platform=linux%2Farm64&fromImage=shop%2Fweb&tag=1",
      "POST /images/create?fromImage=shop%2Fweb&tag=1",
    ]);
  });

  it("repeats what Docker says of any other failure", async () => {
    respond = (_request, response) => json(response, 404, { message: "manifest unknown" });
    await expect(driver.pullImage("shop/web:1")).rejects.toThrow("pull image: manifest unknown");
  });
});

describe("readImage", () => {
  /** An entry of a tar archive, without the sums nobody here checks. */
  const entry = (kind: string, name: string, content: Buffer | string = ""): Buffer => {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write(body.length.toString(8).padStart(11, "0"), 124);
    header.write(kind, 156);
    return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  };
  const END = Buffer.alloc(1024);
  const stat = (linkTarget = "") =>
    Buffer.from(JSON.stringify({ name: "x", size: 1, mode: 493, linkTarget })).toString("base64");

  /** What a container of the image has at each path, and what it was made with. */
  let files: Record<string, { archive: Buffer; linkTarget?: string }>;
  let config: Record<string, unknown>;
  let made: { HostConfig?: Record<string, unknown>; Entrypoint?: string[] };

  beforeEach(() => {
    files = {};
    config = {};
    made = {};
    respond = (request, response) => {
      const url = new URL(request.url ?? "", "http://docker");
      if (request.method === "GET" && url.pathname === "/images/shop/web:1/json") {
        json(response, 200, { Id: "sha256:1", Config: config });
      } else if (request.method === "POST" && url.pathname === "/containers/create") {
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          made = JSON.parse(body);
          json(response, 201, { Id: "c1" });
        });
      } else if (request.method === "DELETE" && url.pathname === "/containers/c1") {
        json(response, 204, "");
      } else if (request.method === "GET" && url.pathname === "/containers/c1/archive") {
        const file = files[url.searchParams.get("path") ?? ""];
        if (file === undefined) {
          json(response, 404, { message: "Could not find the file in container c1" });
          return;
        }
        response.setHeader("content-type", "application/x-tar");
        response.setHeader("x-docker-container-path-stat", stat(file.linkTarget));
        response.end(file.archive);
      } else {
        json(response, 500, { message: "not expected" });
      }
    };
  });

  const read = <T>(what: (image: ImageContents) => Promise<T>) => driver.readImage("shop/web:1", what);

  it("reads how a file begins in a container that never starts, and takes the container away", async () => {
    config = { Entrypoint: ["/entry.sh"], Cmd: ["nginx"], Env: ["PATH=/bin"], WorkingDir: "/app" };
    files["/entry.sh"] = { archive: Buffer.concat([entry("0", "entry.sh", "#!/bin/sh\nexec $@\n"), END]) };
    const seen = await read(async ({ argv, env, directory, head }) => ({
      argv,
      env,
      directory,
      head: (await head("/entry.sh", 9))?.toString(),
      short: (await head("/entry.sh", 4096))?.length,
      missing: await head("/nothing", 9),
    }));
    expect(seen).toEqual({
      argv: ["/entry.sh", "nginx"],
      env: ["PATH=/bin"],
      directory: "/app",
      head: "#!/bin/sh",
      short: 18,
      missing: null,
    });
    expect(made.HostConfig?.NetworkMode).toBe("none");
    expect(requests.some((line) => line.includes("/start"))).toBe(false);
    expect(requests.at(-1)).toBe("DELETE /containers/c1?force=true&v=true");
  });

  it("follows a link to what it leads to", async () => {
    files["/bin/sh"] = {
      archive: Buffer.concat([entry("2", "sh"), END]),
      linkTarget: "/bin/busybox",
    };
    files["/bin/busybox"] = { archive: Buffer.concat([entry("0", "busybox", "\x7fELF"), END]) };
    expect((await read(({ head }) => head("/bin/sh", 64)))?.toString("latin1")).toBe("\x7fELF");
  });

  it("skips what an archive says of a file before the file itself", async () => {
    files["/server"] = {
      archive: Buffer.concat([
        entry("x", "PaxHeaders/server", `30 mtime=1700000000.123456789\n${"a".repeat(600)}`),
        entry("0", "server", "\x7fELF and the rest of it"),
        END,
      ]),
    };
    expect((await read(({ head }) => head("/server", 4)))?.toString("latin1")).toBe("\x7fELF");
  });

  it("says that a folder is no file", async () => {
    files["/srv"] = { archive: Buffer.concat([entry("5", "srv/"), entry("0", "srv/a", "text"), END]) };
    expect(await read(({ head }) => head("/srv", 64))).toBeNull();
  });

  it("makes no volume for those an image declares", async () => {
    config = { Volumes: { "/var/lib/data": {} } };
    await read(async () => null);
    expect(made.HostConfig?.Mounts).toEqual([{ Type: "tmpfs", Source: "", Target: "/var/lib/data" }]);
  });

  it("takes the container away when reading fails too", async () => {
    await expect(
      read(async () => {
        throw new Error("no luck");
      }),
    ).rejects.toThrow("no luck");
    expect(requests.at(-1)).toBe("DELETE /containers/c1?force=true&v=true");
  });
});

describe("publishedPlatforms", () => {
  it("says which processors an image is published for, asked with the registry's password", async () => {
    let auth: string | undefined;
    respond = (request, response) => {
      auth = request.headers["x-registry-auth"] as string | undefined;
      json(response, 200, {
        Descriptor: { digest: "sha256:1" },
        Platforms: [
          { architecture: "amd64", os: "linux" },
          { architecture: "arm64", os: "linux", variant: "v8" },
          { architecture: "arm64", os: "linux", variant: "v9" },
          // What it was built with, and a build for another system.
          { architecture: "unknown", os: "unknown" },
          { architecture: "amd64", os: "windows" },
        ],
      });
    };
    expect(
      await driver.publishedPlatforms("registry.example.com/shop/web:1", {
        registryAuth: { username: "ada", password: "secret", serveraddress: "registry.example.com" },
      }),
    ).toEqual(["linux/amd64", "linux/arm64"]);
    expect(requests).toEqual(["GET /distribution/registry.example.com/shop/web:1/json"]);
    expect(JSON.parse(Buffer.from(auth ?? "", "base64").toString())).toMatchObject({ username: "ada" });
  });

  it("fails as the registry does", async () => {
    respond = (_request, response) => json(response, 401, { message: "unauthorized" });
    await expect(driver.publishedPlatforms("shop/web:1")).rejects.toThrow("ask the registry: unauthorized");
  });
});

describe("removeVolume", () => {
  it("sends force to Docker", async () => {
    respond = (_request, response) => {
      response.statusCode = 204;
      response.end();
    };

    await driver.removeVolume("data", { force: true });

    expect(requests).toEqual(["DELETE /volumes/data?force=true"]);
  });

  it("does not force unless asked", async () => {
    respond = (_request, response) => {
      response.statusCode = 204;
      response.end();
    };

    await driver.removeVolume("data");

    expect(requests).toEqual(["DELETE /volumes/data?force=false"]);
  });

  it("treats a volume that is already gone as removed", async () => {
    respond = (_request, response) => json(response, 404, { message: "no such volume" });
    await expect(driver.removeVolume("data", { force: true })).resolves.toBeUndefined();
  });

  it("reports a volume that is still in use", async () => {
    respond = (_request, response) => json(response, 409, { message: "volume is in use" });

    const failure = await driver.removeVolume("data").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DockerDriverError);
    expect(failure).toMatchObject({ statusCode: 409 });
    expect((failure as Error).message).toContain("volume is in use");
  });
});

describe("the build cache", () => {
  it("tells when each layer was made, which is how to know what is built on what", async () => {
    respond = (_request, response) =>
      json(response, 200, {
        BuildCache: [
          {
            ID: "kz9m8ilgufz11jprf5n4kfq5r",
            " Parents": ["yghvbkxvm4422luv3ubfyyig9"],
            Type: "regular",
            Description: "mount / from exec /bin/sh -c npm install",
            InUse: false,
            Shared: true,
            Size: 4542,
            CreatedAt: "2026-12-16T18:41:59.255812127Z",
            LastUsedAt: "2026-12-16T18:45:14.254923297Z",
            UsageCount: 3,
          },
          { ID: "bare" },
        ],
      });

    expect(await driver.listBuildCache()).toEqual([
      {
        id: "kz9m8ilgufz11jprf5n4kfq5r",
        sizeBytes: 4542,
        inUse: false,
        shared: true,
        description: "mount / from exec /bin/sh -c npm install",
        createdAt: "2026-12-16T18:41:59.255812127Z",
        lastUsedAt: "2026-12-16T18:45:14.254923297Z",
      },
      {
        id: "bare",
        sizeBytes: 0,
        inUse: false,
        shared: false,
        description: "",
        createdAt: null,
        lastUsedAt: null,
      },
    ]);
    expect(requests).toEqual(["GET /system/df?type=build-cache"]);
  });

  it("measures what each image has alone, without having Docker measure its volumes", async () => {
    const images = [
      { Id: "sha256:one", Size: 900, SharedSize: 600 },
      // Docker did not add this one up.
      { Id: "sha256:two", Size: 500, SharedSize: -1 },
      // It is not always one count that says both.
      { Id: "sha256:three", Size: 500, SharedSize: 501 },
    ];
    const alone = new Map([
      ["sha256:one", 300],
      ["sha256:two", 500],
      ["sha256:three", 0],
    ]);
    respond = (_request, response) => json(response, 200, { LayersSize: 1400, Images: images });
    expect(await driver.imageSizes()).toEqual(alone);
    expect(requests).toEqual(["GET /system/df?type=image"]);

    respond = (_request, response) => json(response, 200, { ImageUsage: { TotalCount: 2, Items: images } });
    expect(await driver.imageSizes()).toEqual(alone);
    respond = (_request, response) => json(response, 200, { ImageUsage: { TotalCount: 0 } });
    expect(await driver.imageSizes()).toEqual(new Map());
  });

  it("says which layers went, as Docker keeps one that another is built on without an error", async () => {
    respond = (request, response) =>
      json(
        response,
        200,
        decodeURIComponent(request.url ?? "").includes('"last"')
          ? { CachesDeleted: ["last"], SpaceReclaimed: 12 }
          : { CachesDeleted: null, SpaceReclaimed: 0 },
      );

    expect(await driver.removeBuildCache(["first", "last"])).toEqual(["last"]);
    expect(requests.map((request) => decodeURIComponent(request))).toEqual([
      'POST /build/prune?all=true&filters={"id":["first"]}',
      'POST /build/prune?all=true&filters={"id":["last"]}',
    ]);
  });
});

describe("listTasks", () => {
  it("answers with nothing for a service Docker does not know, like FakeDriver", async () => {
    respond = (request, response) => {
      if (request.url?.startsWith("/tasks")) {
        json(response, 404, { message: "service shop_web not found" });
      } else {
        json(response, 200, []);
      }
    };

    await expect(driver.listTasks({ service: "shop_web" })).resolves.toEqual([]);
  });

  it("still reports any other failure", async () => {
    respond = (_request, response) => json(response, 500, { message: "daemon on fire" });

    const failure = await driver.listTasks({ service: "shop_web" }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DockerDriverError);
    expect(failure).toMatchObject({ statusCode: 500 });
  });

  it("lists tasks when the service exists", async () => {
    respond = (request, response) => {
      if (request.url?.startsWith("/tasks")) {
        json(response, 200, [
          {
            ID: "t1",
            ServiceID: "s1",
            DesiredState: "running",
            CreatedAt: "2026-01-01T00:00:00Z",
            UpdatedAt: "2026-01-01T00:00:00Z",
            Spec: { ContainerSpec: { Image: "nginx" } },
            Status: { State: "running" },
          },
        ]);
      } else {
        json(response, 200, [{ ID: "s1", Spec: { Name: "shop_web" } }]);
      }
    };

    const tasks = await driver.listTasks({ service: "shop_web" });

    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: "t1", serviceName: "shop_web", state: "running" });
  });

  it("dates a task from when it came to its state, and not from when Docker last wrote it down", async () => {
    respond = (request, response) => {
      if (request.url?.startsWith("/tasks")) {
        json(response, 200, [
          {
            ID: "t1",
            ServiceID: "s1",
            DesiredState: "shutdown",
            CreatedAt: "2026-01-01T09:59:00Z",
            // Swarm came back two hours after this task had failed, and wrote every task again.
            UpdatedAt: "2026-01-01T12:00:00Z",
            Spec: { ContainerSpec: { Image: "nginx" } },
            Status: { Timestamp: "2026-01-01T10:00:00Z", State: "failed", Err: "task: non-zero exit (3)" },
          },
        ]);
      } else {
        json(response, 200, [{ ID: "s1", Spec: { Name: "shop_web" } }]);
      }
    };

    const [task] = await driver.listTasks({ service: "shop_web" });

    expect(task).toMatchObject({ state: "failed", updatedAt: "2026-01-01T10:00:00Z" });
  });

  it("has no container for a task whose container Docker could not make", async () => {
    respond = (request, response) => {
      if (request.url?.startsWith("/tasks")) {
        json(response, 200, [
          {
            ID: "t1",
            ServiceID: "s1",
            DesiredState: "shutdown",
            CreatedAt: "2026-01-01T09:59:00Z",
            UpdatedAt: "2026-01-01T10:00:00Z",
            Spec: { ContainerSpec: { Image: "nginx" } },
            Status: {
              State: "rejected",
              Err: 'invalid mount config for type "bind": bind source path does not exist: /missing',
              ContainerStatus: { ContainerID: "", PID: 0, ExitCode: 0 },
            },
          },
        ]);
      } else {
        json(response, 200, [{ ID: "s1", Spec: { Name: "shop_web" } }]);
      }
    };

    const [task] = await driver.listTasks({ service: "shop_web" });

    expect(task).toMatchObject({ state: "rejected", containerId: null });
  });
});

describe("a question Docker sends to another address", () => {
  it("fails like any other, for one answer as for a stream, and is asked nowhere else", async () => {
    let askedElsewhere = 0;
    const elsewhere = createServer((_request, response) => {
      askedElsewhere += 1;
      response.end();
    });
    await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
    const { port } = elsewhere.address() as AddressInfo;
    respond = (_request, response) => {
      response.statusCode = 301;
      response.setHeader("location", `http://127.0.0.1:${port}/containers/json`);
      response.end();
    };

    await expect(driver.inspectPlainContainer("web")).rejects.toThrow(DockerDriverError);
    await expect(driver.containerLogs("web").next()).rejects.toThrow(DockerDriverError);
    // Long enough for a request that would already be on its way.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => elsewhere.close(resolve));

    expect(requests).toHaveLength(2);
    expect(askedElsewhere).toBe(0);
  });
});

describe("taskAccess", () => {
  it("reads the host paths bound into a task and the capabilities added to it", async () => {
    respond = (_request, response) =>
      json(response, 200, {
        ID: "t1",
        ServiceID: "s1",
        DesiredState: "running",
        CreatedAt: "2026-01-01T00:00:00Z",
        UpdatedAt: "2026-01-01T00:00:00Z",
        Spec: {
          ContainerSpec: {
            Image: "nginx",
            Mounts: [
              { Type: "bind", Source: "/srv/shared", Target: "/data" },
              { Type: "volume", Source: "shop_web_data", Target: "/var/data" },
            ],
            CapabilityAdd: ["NET_ADMIN"],
          },
        },
        Status: { State: "running" },
      });

    await expect(driver.taskAccess("t1")).resolves.toEqual({
      binds: ["/srv/shared"],
      capabilityAdd: ["NET_ADMIN"],
    });
    expect(requests).toEqual([expect.stringMatching(/^GET \/tasks\/t1/)]);
  });

  it("answers null for a task Docker does not know", async () => {
    respond = (_request, response) => json(response, 404, { message: "task not found" });

    await expect(driver.taskAccess("gone")).resolves.toBeNull();
  });
});

describe("pipeHelper", () => {
  it("has the messages come on a connection of their own, from before the start", async () => {
    const order: string[] = [];
    const connections = new Map<string, Duplex>();
    server.on("upgrade", (request, socket) => {
      const parts = new URL(request.url ?? "", "http://docker").searchParams;
      const name = ["stdin", "stdout", "stderr"].filter((part) => parts.get(part) === "true").join("+");
      order.push(name);
      connections.set(name, socket);
      socket.on("error", () => {});
      socket.on("end", () => socket.destroy());
      socket.resume();
      socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    });
    let end: () => void = () => {};
    const over = new Promise<void>((resolve) => (end = resolve));
    respond = (request, response) => {
      const [path] = (request.url ?? "").split("?");
      if (path?.endsWith("/start") === true) {
        order.push("start");
        response.statusCode = 204;
        response.end();
      } else if (path?.endsWith("/wait") === true) {
        void over.then(() => json(response, 200, { StatusCode: 23 }));
      } else {
        json(response, request.method === "DELETE" ? 204 : 201, { Id: "h1" });
      }
    };

    const session = await driver.pipeHelper({ image: "opsifier:1", command: ["cat"], user: "33:33" });
    const said = { stream: "", messages: "" };
    session.stream.on("data", (chunk: Buffer) => (said.stream += chunk.toString()));
    session.messages?.on("data", (chunk: Buffer) => (said.messages += chunk.toString()));
    connections.get("stdin+stdout")?.end("its output");
    connections.get("stderr")?.write("its messages");
    end();
    // The last of either can still be on its way when the process has ended.
    setTimeout(() => connections.get("stderr")?.end(", to the last"), 30);

    await expect(session.exited()).resolves.toBe(23);
    expect(order).toEqual(["stdin+stdout", "stderr", "start"]);
    expect(said).toEqual({ stream: "its output", messages: "its messages, to the last" });
    await session.terminate?.();
    expect(requests.at(-1)).toMatch(/^DELETE \/containers\/h1/);
  });
});

describe("execAttach", () => {
  it("ends a command as the user it runs as, who may be the only one able to", async () => {
    const created: Array<{ Cmd: string[]; User?: string }> = [];
    // What starting a command answers with, before the connection carries its input and output.
    server.on("upgrade", (_request, socket) => {
      socket.on("error", () => {});
      // Closed with its client, or the server would wait for it.
      socket.on("end", () => socket.destroy());
      socket.resume();
      socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    });
    respond = (request, response) => {
      if (request.url?.endsWith("/exec") !== true) {
        json(response, 200, {});
        return;
      }
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        created.push(JSON.parse(body));
        json(response, 201, { Id: `exec${created.length}` });
      });
    };

    const session = await driver.execAttach({
      service: "shop_web",
      containerId: "c1",
      command: ["tar", "-x"],
      tty: false,
      user: "33:33",
    });
    await session.terminate?.();

    expect(created.map(({ Cmd, User }) => [Cmd[0], User])).toEqual([
      ["tar", "33:33"],
      ["/bin/sh", "33:33"],
    ]);
  });

  it("doesn't wait for input to be taken by a program that has ended", async () => {
    const connections: Duplex[] = [];
    // As Docker does: the output ends, and the input is neither read nor refused.
    server.on("upgrade", (_request, socket) => {
      connections.push(socket);
      socket.on("error", () => {});
      socket.pause();
      socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
      setTimeout(() => socket.end("that is enough"), 20);
    });
    // Its output ends a moment before Docker counts it as ended.
    let asked = 0;
    respond = (request, response) => {
      if (request.url?.endsWith("/exec") === true) {
        json(response, 201, { Id: "exec1" });
        return;
      }
      asked += 1;
      json(response, 200, asked === 1 ? { Running: true } : { Running: false, ExitCode: 3 });
    };

    try {
      const { stream, exited } = await driver.execAttach({
        service: "shop_web",
        containerId: "c1",
        command: ["head", "-c", "1"],
        tty: false,
      });
      stream.on("error", () => {});
      let output = "";
      stream.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      stream.write(Buffer.alloc(32 << 20));

      await expect(exited()).resolves.toBe(3);
      expect(output).toBe("that is enough");
      expect(stream.writableFinished).toBe(false);
      expect(asked).toBe(3);
    } finally {
      for (const connection of connections) {
        connection.destroy();
      }
    }
  });
});

/** Reads a request's JSON body, for the calls that send one. */
function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let text = "";
    request.on("data", (chunk) => {
      text += String(chunk);
    });
    request.on("end", () => resolve(text === "" ? {} : (JSON.parse(text) as Record<string, unknown>)));
  });
}

describe("engineInfo", () => {
  const engine = async (info: Record<string, unknown>) => {
    respond = (request, response) =>
      json(response, 200, request.url === "/info" ? info : { Version: "29.1.0", ApiVersion: "1.52" });
    return driver.engineInfo();
  };

  it("tells whether Docker keeps containers through its restarts, and confines them with SELinux", async () => {
    expect(
      await engine({
        LiveRestoreEnabled: true,
        SecurityOptions: ["name=seccomp,profile=builtin", "name=selinux", "name=cgroupns"],
      }),
    ).toMatchObject({ liveRestore: true, selinux: true });
  });

  it("takes neither for granted when Docker says nothing of them", async () => {
    expect(
      await engine({ SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin"] }),
    ).toMatchObject({
      liveRestore: false,
      selinux: false,
    });
    expect(await engine({ SecurityOptions: null })).toMatchObject({ liveRestore: false, selinux: false });
  });
});

describe("where an image came from", () => {
  /** What Docker says of the image, and of its image store. */
  const answers = (image: Record<string, unknown>, store: string) => {
    respond = (request, response) =>
      json(
        response,
        200,
        request.url?.startsWith("/images/")
          ? { Id: "sha256:1", ...image }
          : { DriverStatus: [["driver-type", store]] },
      );
  };
  const digests = { RepoDigests: ["example/site@sha256:1", "registry.example.com:5000/site@sha256:1"] };

  it("is what Docker says it fetched it from, and nowhere for one it built", async () => {
    answers({ ...digests, Identity: { Pull: [{ Repository: "docker.io/example/site" }] } }, "");
    expect(await driver.imageOrigins("sha256:1")).toEqual(["docker.io/example/site"]);
    answers({ ...digests, Identity: { Build: [{ Ref: "abc" }] } }, "");
    expect(await driver.imageOrigins("sha256:1")).toEqual([]);
  });

  it("is told by its digests on a Docker that doesn't say, where only a registry gives one", async () => {
    answers(digests, "overlay2");
    expect(await driver.imageOrigins("sha256:1")).toEqual(["example/site", "registry.example.com:5000/site"]);
  });

  it("is unknown when that Docker makes digests up for what it builds", async () => {
    answers(digests, "io.containerd.snapshotter.v1");
    expect(await driver.imageOrigins("sha256:1")).toEqual([]);
  });
});

describe("a helper container", () => {
  it("runs its command instead of the program its image starts, out of SELinux's confinement", async () => {
    let sent: Record<string, unknown> = {};
    respond = (request, response) => {
      void bodyOf(request).then((body) => {
        if (request.url?.startsWith("/containers/create")) {
          sent = body;
          json(response, 201, { Id: "c0ffee", Warnings: [] });
        } else {
          json(response, 500, { message: "stop here" });
        }
      });
    };

    await driver
      .runHelper({ image: "opsifier:1", command: ["df", "-k", "/host"], binds: ["/:/host:ro"] })
      .catch(() => undefined);

    // The panel's own image starts the panel, which would take these for its own arguments.
    expect(sent).toMatchObject({
      Image: "opsifier:1",
      Entrypoint: ["df", "-k", "/host"],
      Cmd: [],
      HostConfig: { Binds: ["/:/host:ro"], SecurityOpt: ["label=disable"], Privileged: false },
    });
  });

  /** One that runs until Docker is told to stop or remove it, and what Docker was told from then on. */
  async function toldToStop(options: { stopGraceSeconds?: number }): Promise<string[]> {
    const controller = new AbortController();
    let end = () => {};
    respond = (request, response) => {
      if (request.url?.startsWith("/containers/create")) {
        json(response, 201, { Id: "c0ffee", Warnings: [] });
      } else if (request.url === "/containers/c0ffee/wait") {
        end = () => {
          end = () => {};
          json(response, 200, { StatusCode: 130 });
        };
        requests.length = 0;
        controller.abort(new Error("The panel is shutting down."));
      } else {
        response.statusCode = 204;
        response.end();
        if (request.method === "DELETE" || request.url?.includes("/stop")) {
          end();
        }
      }
    };
    const run = driver.runHelper({
      image: "opsifier:1",
      command: ["restic", "backup"],
      signal: controller.signal,
      ...options,
    });
    await expect(run).rejects.toThrow("The panel is shutting down.");
    return requests.slice();
  }

  it("is asked to end before it is removed, when it has something to put away", async () => {
    expect(await toldToStop({ stopGraceSeconds: 5 })).toEqual([
      "POST /containers/c0ffee/stop?t=5",
      "DELETE /containers/c0ffee?force=true",
    ]);
  });

  it("is removed at once otherwise", async () => {
    expect((await toldToStop({}))[0]).toBe("DELETE /containers/c0ffee?force=true");
  });

  it("never runs on when it is told to stop while it is only being made", async () => {
    const controller = new AbortController();
    respond = (request, response) => {
      if (request.url?.startsWith("/containers/create")) {
        controller.abort(new Error("The panel is shutting down."));
        json(response, 201, { Id: "c0ffee", Warnings: [] });
      } else {
        response.statusCode = 204;
        response.end();
      }
    };

    await expect(
      driver.runHelper({ image: "opsifier:1", command: ["sleep", "1d"], signal: controller.signal }),
    ).rejects.toThrow("The panel is shutting down.");

    expect(requests.at(-1)).toBe("DELETE /containers/c0ffee?force=true");
    expect(requests).not.toContain("POST /containers/c0ffee/wait");
  });
});

describe("a container shut in for the private network", () => {
  it("runs its own program with the rights it is given and no other", async () => {
    const sent: Array<Record<string, unknown>> = [];
    respond = (request, response) => {
      void bodyOf(request).then((body) => {
        sent.push(body);
        json(response, 201, { Id: "c0ffee", Warnings: [] });
      });
    };

    const id = await driver.createPlainContainer({
      name: "opsifier-private-gateway",
      image: "opsifier:1",
      env: [],
      labels: {},
      binds: [{ source: "/data/private-network", target: "/config", readOnly: true }],
      ports: [],
      udpPorts: [51820],
      networks: [],
      stopTimeoutSeconds: 1,
      command: ["/bin/sh", "-c", "exec sleep infinity"],
      confined: { capabilities: ["NET_ADMIN"], sysctls: { "net.ipv4.ip_forward": "1" } },
      limits: { memoryBytes: 256 * 1024 * 1024, cpus: 0.5, processes: 64 },
      nameServers: ["127.0.0.1"],
    });
    await driver.connectNetwork("opsifier-private", id, { address: "10.212.0.2" });
    await driver.connectNetwork("opsifier-shop", id, { aliases: ["shop_db", "db"] });

    expect(sent[0]).toMatchObject({
      Entrypoint: ["/bin/sh", "-c", "exec sleep infinity"],
      Cmd: [],
      Healthcheck: { Test: ["NONE"] },
      ExposedPorts: { "51820/udp": {} },
      HostConfig: {
        Mounts: [{ Type: "bind", Source: "/data/private-network", Target: "/config", ReadOnly: true }],
        PortBindings: { "51820/udp": [{ HostPort: "51820" }] },
        CapDrop: ["ALL"],
        CapAdd: ["NET_ADMIN"],
        Sysctls: { "net.ipv4.ip_forward": "1" },
        SecurityOpt: ["no-new-privileges"],
        ReadonlyRootfs: true,
        Memory: 256 * 1024 * 1024,
        MemorySwap: 256 * 1024 * 1024,
        NanoCpus: 500_000_000,
        PidsLimit: 64,
        Dns: ["127.0.0.1"],
      },
    });
    expect(sent.slice(1)).toEqual([
      { Container: id, EndpointConfig: { Aliases: [], IPAMConfig: { IPv4Address: "10.212.0.2" } } },
      { Container: id, EndpointConfig: { Aliases: ["shop_db", "db"] } },
    ]);
  });

  it("is on a network of its own that leads nowhere else", async () => {
    let sent: Record<string, unknown> = {};
    respond = (request, response) => {
      if (request.method === "GET") {
        json(response, 200, {
          Id: "n1",
          Name: "opsifier-private",
          Driver: "overlay",
          Scope: "swarm",
          Attachable: true,
          IPAM: { Config: [{ Subnet: "10.212.0.0/20" }] },
        });
        return;
      }
      void bodyOf(request).then((body) => {
        sent = body;
        json(response, 201, { Id: "n1" });
      });
    };

    const network = await driver.createNetwork({
      name: "opsifier-private",
      attachable: true,
      internal: true,
      addresses: { subnet: "10.212.0.0/20", range: "10.212.8.0/21" },
    });

    expect(sent).toMatchObject({
      Driver: "overlay",
      Attachable: true,
      Internal: true,
      IPAM: { Config: [{ Subnet: "10.212.0.0/20", IPRange: "10.212.8.0/21" }] },
    });
    expect(network.subnets).toEqual(["10.212.0.0/20"]);
  });
});

describe("the proxy's plain container", () => {
  it("is created on the default bridge with its ports and folder, then joins its networks", async () => {
    let sent: Record<string, unknown> = {};
    respond = (request, response) => {
      void bodyOf(request).then((body) => {
        if (request.url?.startsWith("/containers/create")) {
          sent = body;
          json(response, 201, { Id: "c0ffee", Warnings: [] });
        } else {
          response.statusCode = 200;
          response.end();
        }
      });
    };

    const id = await driver.createPlainContainer({
      name: "opsifier-traefik",
      image: "traefik:3",
      env: ["A=1"],
      labels: { "opsifier.managed": "true" },
      binds: [{ source: "/var/lib/opsifier/traefik", target: "/var/lib/opsifier/traefik" }],
      ports: [80, 443],
      networks: ["opsifier", "shop_proxy"],
      stopTimeoutSeconds: 5,
    });

    expect(id).toBe("c0ffee");
    // The client repeats the options in the query string; Docker reads the body.
    expect(requests[0]).toMatch(/^POST \/containers\/create\?name=opsifier-traefik(&|$)/);
    expect(requests.slice(1)).toEqual([
      "POST /networks/opsifier/connect",
      "POST /networks/shop_proxy/connect",
    ]);
    expect(sent).toMatchObject({
      Image: "traefik:3",
      Env: ["A=1"],
      StopTimeout: 5,
      ExposedPorts: { "80/tcp": {}, "443/tcp": {} },
      HostConfig: {
        PortBindings: { "80/tcp": [{ HostPort: "80" }], "443/tcp": [{ HostPort: "443" }] },
        RestartPolicy: { Name: "unless-stopped" },
        Mounts: [{ Type: "bind", Source: "/var/lib/opsifier/traefik", Target: "/var/lib/opsifier/traefik" }],
        // Its log has an end, and SELinux keeps confining it: it is what visitors reach.
        LogConfig: { Type: "json-file", Config: { "max-size": "50m", "max-file": "5" } },
      },
    });
    expect((sent.HostConfig as Record<string, unknown>).NetworkMode).toBeUndefined();
    expect((sent.HostConfig as Record<string, unknown>).SecurityOpt).toBeUndefined();
  });

  it("removes what it created when a network can't be joined", async () => {
    respond = (request, response) => {
      if (request.url?.startsWith("/containers/create")) {
        json(response, 201, { Id: "c0ffee", Warnings: [] });
      } else if (request.url?.startsWith("/networks/")) {
        json(response, 404, { message: "network shop_proxy not found" });
      } else {
        response.statusCode = 204;
        response.end();
      }
    };

    await expect(
      driver.createPlainContainer({
        name: "opsifier-traefik",
        image: "traefik:3",
        env: [],
        labels: {},
        binds: [],
        ports: [80],
        networks: ["shop_proxy"],
        stopTimeoutSeconds: 5,
      }),
    ).rejects.toBeInstanceOf(DockerDriverError);
    expect(requests.at(-1)).toMatch(/^DELETE \/containers\/c0ffee/);
  });

  it("reads what it is from Docker, with the networks it is on", async () => {
    respond = (_request, response) =>
      json(response, 200, {
        Id: "c0ffee",
        Name: "/opsifier-traefik",
        RestartCount: 2,
        State: { Status: "running", ExitCode: 0, StartedAt: "2026-11-16T20:00:00Z" },
        Config: { Image: "traefik:3", Env: ["A=1"], Labels: { "opsifier.managed": "true" } },
        HostConfig: {
          Mounts: [{ Type: "bind", Source: "/data/traefik", Target: "/data/traefik" }],
          PortBindings: {
            "80/tcp": [{ HostPort: "80" }],
            "443/tcp": [{ HostPort: "443" }],
            "443/udp": [{ HostPort: "443" }],
          },
        },
        NetworkSettings: {
          Networks: {
            opsifier: { NetworkID: "n1", IPAddress: "10.0.1.7" },
            shop_proxy: { NetworkID: "n2", IPAddress: "" },
          },
        },
      });

    const info = await driver.inspectPlainContainer("opsifier-traefik");

    expect(info).toEqual({
      id: "c0ffee",
      name: "opsifier-traefik",
      image: "traefik:3",
      state: "running",
      exitCode: null,
      startedAt: "2026-11-16T20:00:00Z",
      restartCount: 2,
      logsBounded: false,
      env: ["A=1"],
      labels: { "opsifier.managed": "true" },
      binds: [{ source: "/data/traefik", target: "/data/traefik" }],
      ports: [80, 443],
      udpPorts: [443],
      networks: [
        { name: "opsifier", id: "n1", address: "10.0.1.7" },
        { name: "shop_proxy", id: "n2", address: null },
      ],
    });
  });

  it("is null when Docker has no such container, and never started when Docker says the zero time", async () => {
    respond = (_request, response) => json(response, 404, { message: "No such container: opsifier-traefik" });
    await expect(driver.inspectPlainContainer("opsifier-traefik")).resolves.toBeNull();

    respond = (_request, response) =>
      json(response, 200, {
        Id: "c1",
        Name: "/x",
        State: { Status: "created", StartedAt: "0001-01-01T00:00:00Z" },
      });
    await expect(driver.inspectPlainContainer("x")).resolves.toMatchObject({
      startedAt: null,
      exitCode: null,
    });
  });

  it("says when any container was last started", async () => {
    const startOf = (StartedAt: string) => {
      respond = (_request, response) => json(response, 200, { Id: "c1", State: { StartedAt } });
      return driver.containerStartedAt("c1");
    };
    expect(await startOf("2026-12-31T17:00:00.123456789Z")).toBe("2026-12-31T17:00:00.123456789Z");
    expect(await startOf("0001-01-01T00:00:00Z")).toBeNull();
    respond = (_request, response) => json(response, 404, { message: "No such container: c1" });
    expect(await driver.containerStartedAt("c1")).toBeNull();
  });

  it("says how a container ended, once it did", async () => {
    const endOf = (State: unknown, Memory = 0, Healthcheck?: unknown) => {
      respond = (_request, response) =>
        json(response, 200, { Id: "c1", State, Config: { Healthcheck }, HostConfig: { Memory } });
      return driver.containerEnd("c1");
    };

    expect(
      await endOf(
        { Status: "exited", ExitCode: 137, OOMKilled: true, FinishedAt: "2026-12-31T17:00:00Z" },
        64 * 1024 * 1024,
      ),
    ).toEqual({
      endedAt: "2026-12-31T17:00:00Z",
      exitCode: 137,
      unhealthy: false,
      outOfMemory: true,
      memoryLimitBytes: 64 * 1024 * 1024,
    });
    // One whose command could not be started never ran, and has no limit here.
    expect(
      await endOf({ Status: "created", ExitCode: 127, OOMKilled: false, FinishedAt: "0001-01-01T00:00:00Z" }),
    ).toEqual({ endedAt: null, exitCode: 127, unhealthy: false, outOfMemory: false, memoryLimitBytes: null });
    expect(await endOf({ Status: "running", ExitCode: 0, FinishedAt: "2026-12-31T17:00:00Z" })).toBeNull();

    // Docker says "unhealthy" of any container that had a check once it has ended, so what counts is how often it failed.
    const checked = async (FailingStreak: number, Retries?: number) => {
      const State = { Status: "exited", ExitCode: 0, Health: { Status: "unhealthy", FailingStreak } };
      return (await endOf(State, 0, { Test: ["CMD", "check"], Retries }))?.unhealthy;
    };
    expect(await checked(0)).toBe(false);
    expect(await checked(2)).toBe(false);
    expect(await checked(3)).toBe(true);
    expect(await checked(3, 0)).toBe(true);
    expect(await checked(4, 5)).toBe(false);
    expect(await checked(5, 5)).toBe(true);

    respond = (_request, response) => json(response, 404, { message: "No such container: c1" });
    expect(await driver.containerEnd("c1")).toBeNull();
  });

  it("knows a log that nothing stops from growing, as earlier versions left the proxy's", async () => {
    const bounded = async (LogConfig: unknown) => {
      respond = (_request, response) =>
        json(response, 200, { Id: "c1", Name: "/x", HostConfig: { LogConfig } });
      return (await driver.inspectPlainContainer("x"))?.logsBounded;
    };

    expect(await bounded({ Type: "json-file", Config: {} })).toBe(false);
    expect(await bounded(undefined)).toBe(false);
    expect(await bounded({ Type: "json-file", Config: { "max-size": "50m" } })).toBe(true);
    // Docker's other drivers either rotate by themselves or keep nothing on the server.
    expect(await bounded({ Type: "local", Config: {} })).toBe(true);
  });

  it("takes starting one already running, and stopping one already stopped or gone, as done", async () => {
    respond = (_request, response) => {
      response.statusCode = 304;
      response.end();
    };
    await expect(driver.startContainer("opsifier-traefik")).resolves.toBeUndefined();
    await expect(driver.stopContainer("opsifier-traefik", { timeoutSeconds: 5 })).resolves.toBeUndefined();
    respond = (_request, response) => json(response, 404, { message: "No such container" });
    await expect(driver.stopContainer("opsifier-traefik")).resolves.toBeUndefined();
    expect(requests).toContain("POST /containers/opsifier-traefik/stop?t=5");
  });

  it("joins a network it is already on, and leaves one it is not on, without an error", async () => {
    respond = (_request, response) =>
      json(response, 403, {
        message: "endpoint with name opsifier-traefik already exists in network shop_proxy",
      });
    await expect(driver.connectNetwork("shop_proxy", "opsifier-traefik")).resolves.toBeUndefined();

    respond = (_request, response) =>
      json(response, 500, { message: "container c0ffee is not connected to network shop_proxy" });
    await expect(driver.disconnectNetwork("shop_proxy", "opsifier-traefik")).resolves.toBeUndefined();

    respond = (_request, response) => json(response, 404, { message: "network shop_proxy not found" });
    await expect(driver.disconnectNetwork("shop_proxy", "opsifier-traefik")).resolves.toBeUndefined();

    expect(requests).toEqual([
      "POST /networks/shop_proxy/connect",
      "POST /networks/shop_proxy/disconnect",
      "POST /networks/shop_proxy/disconnect",
    ]);
  });

  it("reports a network it can't join", async () => {
    respond = (_request, response) => json(response, 404, { message: "network shop_proxy not found" });

    const failure = await driver
      .connectNetwork("shop_proxy", "opsifier-traefik")
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DockerDriverError);
    expect(failure).toMatchObject({ statusCode: 404 });
  });
});

describe("updateService", () => {
  const spec = {
    Name: "site_web",
    Labels: {},
    TaskTemplate: { ContainerSpec: { Image: "registry.example.com/site/web:1" } },
    Mode: { Replicated: { Replicas: 1 } },
  } as unknown as Parameters<typeof driver.updateService>[1];

  /** Who Docker is told to ask for the image as. */
  async function toldFor(options?: Parameters<typeof driver.updateService>[2]) {
    let header: string | undefined;
    respond = (request, response) => {
      if (request.method === "POST") header = request.headers["x-registry-auth"] as string | undefined;
      json(response, 200, { ID: "s1", Version: { Index: 7 }, Spec: spec });
    };
    await driver.updateService("site_web", spec, options);
    return header === undefined ? undefined : JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  }

  it("says nobody in so many words, since Docker told nothing keeps who it asked as before", async () => {
    expect(await toldFor()).toBeUndefined();
    expect(await toldFor({ registryAuth: null })).toEqual({});
    const somebody = { username: "ci", password: "a", serveraddress: "registry.example.com" };
    expect(await toldFor({ registryAuth: somebody })).toEqual(somebody);
  });
});

describe("what a container wrote", () => {
  const NAMELESS = "f".repeat(64);

  it("is told apart from its image, its mounts, and the volumes Docker made for it", async () => {
    respond = (request, response) => {
      if (request.url === "/containers/c1/changes") {
        json(response, 200, [
          { Path: "/var", Kind: 0 },
          { Path: "/var/www/files", Kind: 1 },
          { Path: "/var/www/gone.txt", Kind: 2 },
        ]);
        return;
      }
      json(response, 200, {
        State: { StartedAt: "2026-12-31T10:00:00Z" },
        Mounts: [
          { Type: "bind", Name: "", Destination: "/etc/app.conf" },
          { Type: "volume", Name: "shop_web_data", Destination: "/data" },
          { Type: "volume", Name: NAMELESS, Destination: "/cache" },
        ],
      });
    };
    await expect(driver.containerWrites("c1")).resolves.toEqual({
      startedAt: "2026-12-31T10:00:00Z",
      paths: [
        { path: "/var", inImage: true },
        { path: "/var/www/files", inImage: false },
      ],
      mounted: ["/etc/app.conf", "/data"],
      nameless: ["/cache"],
    });
  });

  it("is nothing for one that wrote nothing, and for one that is gone", async () => {
    respond = (request, response) =>
      json(response, 200, request.url === "/containers/c1/changes" ? null : { State: {} });
    await expect(driver.containerWrites("c1")).resolves.toEqual({
      startedAt: null,
      paths: [],
      mounted: [],
      nameless: [],
    });
    respond = (_request, response) => json(response, 404, { message: "No such container: c1" });
    await expect(driver.containerWrites("c1")).resolves.toBeNull();
  });

  it("can be asked about one path at a time", async () => {
    const said: Record<string, object> = {
      "/data/a b&c.txt": { size: 7, mode: 420, mtime: "2026-12-31T10:00:00Z", linkTarget: "" },
      "/data": { size: 40, mode: 2147484141, mtime: "2026-12-30T10:00:00Z", linkTarget: "" },
      "/web": { size: 12, mode: 134218239, mtime: "2026-12-30T10:00:00Z", linkTarget: "/srv/web" },
    };
    respond = (request, response) => {
      const stat = said[new URL(request.url ?? "", "http://docker").searchParams.get("path") ?? ""];
      if (stat === undefined) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader(
        "x-docker-container-path-stat",
        Buffer.from(JSON.stringify(stat)).toString("base64"),
      );
      response.end();
    };
    await expect(driver.statInContainer("c1", "/data/a b&c.txt")).resolves.toEqual({
      isFolder: false,
      bytes: 7,
      modifiedAt: "2026-12-31T10:00:00Z",
      leadsTo: null,
    });
    await expect(driver.statInContainer("c1", "/data")).resolves.toMatchObject({ isFolder: true });
    await expect(driver.statInContainer("c1", "/web")).resolves.toMatchObject({
      isFolder: false,
      leadsTo: "/srv/web",
    });
    await expect(driver.statInContainer("c1", "/nowhere")).resolves.toBeNull();
    expect(requests[0]).toBe("HEAD /containers/c1/archive?path=%2Fdata%2Fa%20b%26c.txt");
  });

  it("lets a container go on, says whether it runs, and says any other failure", async () => {
    respond = (_request, response) => {
      response.writeHead(204).end();
    };
    await expect(driver.resumeContainer("c1")).resolves.toBe(true);
    respond = (_request, response) => json(response, 404, { message: "No such container" });
    await expect(driver.resumeContainer("c1")).resolves.toBe(false);
    for (const [code, message] of [
      [409, "Container c1 is not running"],
      [500, "Container c1 is not paused"],
    ] as const) {
      for (const Running of [true, false]) {
        respond = (request, response) =>
          request.method === "GET"
            ? json(response, 200, { State: { Running } })
            : json(response, code, { message });
        await expect(driver.resumeContainer("c1")).resolves.toBe(Running);
      }
    }
    respond = (_request, response) => json(response, 500, { message: "the engine is out of order" });
    await expect(driver.resumeContainer("c1")).rejects.toThrow("out of order");
    await expect(driver.pauseContainer("c1")).rejects.toThrow("out of order");
  });
});

describe("copyIntoVolume", () => {
  let archive: Buffer;
  let received: Buffer;
  let made: { Image?: string; HostConfig?: { NetworkMode?: string; Mounts?: unknown[] } };
  /** What Docker does with what it is given, once the container that holds the volume is made. */
  let put: (request: IncomingMessage, response: ServerResponse) => void;

  beforeEach(() => {
    archive = Buffer.concat([
      entry("5", "files/"),
      entry("0", "files/a.txt", "a"),
      entry("0", "files/image.css", "b".repeat(600)),
      END,
    ]);
    received = Buffer.alloc(0);
    put = (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received = Buffer.concat(chunks);
        response.writeHead(200).end();
      });
    };
    respond = (request, response) => {
      const url = new URL(request.url ?? "", "http://docker");
      if (url.pathname === "/images/shop/web:1/json") {
        // One with a slash at its end is the same folder.
        json(response, 200, { Id: "sha256:1", Config: { Volumes: { "/var/files/": {}, "/cache": {} } } });
      } else if (url.pathname === "/containers/create") {
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          made = JSON.parse(body);
          json(response, 201, { Id: "holder" });
        });
      } else if (request.method === "GET") {
        response.end(archive);
      } else if (request.method === "PUT") {
        put(request, response);
      } else {
        response.writeHead(204).end();
      }
    };
  });

  const copy = (options: Partial<CopyIntoVolumeOptions> = {}) =>
    driver.copyIntoVolume({
      container: "c1",
      from: "/srv/files",
      path: "/var/files",
      volume: "shop_web_files",
      image: "shop/web:1",
      wants: ({ path }) => path !== "/srv/files/image.css",
      maxBytes: 1000,
      ...options,
    });

  it("gives the volume what is wanted, through a container that never starts and goes away", async () => {
    await expect(copy()).resolves.toEqual({ files: 1, bytes: 1 });
    expect(made).toMatchObject({
      Image: "shop/web:1",
      Labels: { [HELPER_LABEL]: "true" },
      HostConfig: {
        NetworkMode: "none",
        Mounts: [
          { Type: "volume", Source: "shop_web_files", Target: "/var/files" },
          { Type: "volume", Source: "shop_web_files", Target: "/.opsifier-volume/files" },
          // Docker would otherwise make a volume for it, and fill it.
          { Type: "tmpfs", Target: "/cache" },
        ],
      },
    });
    expect(received.equals(Buffer.concat([entry("5", "files/"), entry("0", "files/a.txt", "a"), END]))).toBe(
      true,
    );
    expect(requests.map((request) => request.replace(/(create)\?.*/, "$1"))).toEqual([
      "GET /images/shop/web:1/json",
      "POST /containers/create",
      "GET /containers/c1/archive?path=%2Fsrv%2Ffiles",
      "PUT /containers/holder/archive?path=%2F.opsifier-volume",
      "DELETE /containers/holder?force=true&v=true",
    ]);
  });

  it("says why Docker wouldn't have it, without waiting for the rest", async () => {
    // More than a connection takes on its own, so that nobody reads the end of it.
    archive = Buffer.concat([entry("0", "files/big", "x".repeat(20_000_000)), END]);
    put = (_request, response) => json(response, 500, { message: "no space left on device" });
    await expect(copy({ maxBytes: 1e9 })).rejects.toThrow("no space left on device");
    expect(requests.at(-1)).toBe("DELETE /containers/holder?force=true&v=true");
  });

  it("stops when it is too much, when it is cut short, and when it is asked to", async () => {
    await expect(copy({ wants: () => true, maxBytes: 600 })).rejects.toThrow("not enough room");
    const whole = archive;
    archive = whole.subarray(0, 1024);
    await expect(copy()).rejects.toThrow("before the end");
    archive = whole;
    const asked = new AbortController();
    put = () => asked.abort(new Error("cancelled"));
    await expect(copy({ signal: asked.signal })).rejects.toThrow("cancelled");
    expect(requests.filter((request) => request.startsWith("DELETE"))).toHaveLength(3);
  });

  it("ends a container at once, and takes one that no longer runs for done", async () => {
    respond = (_request, response) => {
      response.writeHead(204).end();
    };
    await expect(driver.killContainer("c1")).resolves.toBeUndefined();
    expect(requests.at(-1)).toBe("POST /containers/c1/kill");
    for (const code of [404, 409]) {
      respond = (_request, response) => json(response, code, { message: "not running" });
      await expect(driver.killContainer("c1")).resolves.toBeUndefined();
    }
    respond = (_request, response) => json(response, 500, { message: "the engine is out of order" });
    await expect(driver.killContainer("c1")).rejects.toThrow("out of order");
  });
});
