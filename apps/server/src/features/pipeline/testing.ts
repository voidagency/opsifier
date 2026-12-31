import { createHmac } from "node:crypto";
import {
  type ActionEntry,
  type ActionPage,
  type CliLoginSession,
  type CliLoginStarted,
  type CreatedApiKey,
  type DeliveryEnvironment,
  type IssuedDeploymentTrigger,
  type IssuedDeploymentWebhook,
  type PanelProfile,
  type ProjectPipeline,
  panelProfile,
  type QuietHours,
  type SaveDomainRequest,
  type SavePipelineRequest,
} from "@opsifier/contract";
import { expect, vi } from "vitest";
import type { ApiApp, AppDeps } from "../../core/context";
import { projectProfiles } from "../../core/db/schema";
import type { FakeTools } from "../../core/tools";
import {
  apiErrorOf,
  type CallResult,
  call,
  TEST_ORIGIN,
  TEST_PASSWORD,
  type TestContext,
} from "../../testing/harness";

export type Send = <T = unknown>(method: string, path: string, body?: unknown) => Promise<CallResult<T>>;

export const ENDED = new Set(["succeeded", "failed", "cancelled", "uncertain"]);

/** Hours at which people are at work whenever a test runs, on clocks that never change. */
export function hoursAround(now: number): QuietHours {
  const hour = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  return {
    days: [1, 2, 3, 4, 5, 6, 7],
    from: hour(now - 3_600_000),
    to: hour(now + 3_600_000),
    timeZone: "UTC",
  };
}

/** Something that waits until it is let go. */
function held(): { gate: Promise<void>; release: () => void } {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release: () => release() };
}

/** Keeps a service busy on its server, so that what is asked of it next waits for its turn there. */
export function busy(on: TestContext, serviceName = "web", type = "service.scripts"): () => void {
  const { gate, release } = held();
  on.deps.actions.enqueue({
    type,
    title: "Something else",
    projectName: "shop",
    serviceName,
    run: () => gate,
  });
  return release;
}

/** Holds the next checked deployment once its version is in place, before it looks at the site again. */
export function heldInPlace(on: TestContext): { inPlace: () => Promise<void>; release: () => void } {
  const tools = on.deps.tools as FakeTools;
  const simulated = tools.handler;
  const { gate, release } = held();
  let looks = 0;
  tools.handler = async (request) => {
    if (request.command === "docker" && request.args.includes("--entrypoint=node")) {
      looks += 1;
      await (looks === 2 ? gate : undefined);
    }
    return simulated?.(request);
  };
  return { inPlace: () => vi.waitFor(() => expect(looks).toBe(2), { timeout: 10_000 }), release };
}

/** Says in the sheet of the project that its live site is there, whatever this panel serves. */
export const liveAt = ({ deps }: TestContext, origin: string): void =>
  writeSheet(deps, "shop", {
    targets: [{ role: "production", origin, hosting: "other", accessRef: "none" }],
  });

/** Which of these versions a service runs, by the name somebody gave it. */
export async function versionOf(
  on: TestContext,
  service: string,
  names: readonly string[],
): Promise<string | undefined> {
  const image = (await on.docker.inspectService(service))?.spec.TaskTemplate.ContainerSpec.Image;
  for (const name of names) {
    const known = await on.docker.inspectImage(name);
    if (image !== undefined && [known?.id, known?.digests[0]].includes(image)) {
      return name;
    }
  }
  return image;
}

export const domainAt = (host: string, path = "/", wildcard = false): SaveDomainRequest => ({
  host,
  path,
  wildcard,
  // A certificate for a wildcard takes a resolver of its own.
  https: !wildcard,
  port: 80,
});

/** A project's sheet, as whoever keeps it would save it, with what this says of it. */
export function writeSheet(
  { db, now }: Pick<AppDeps, "db" | "now">,
  projectName: string,
  said: Partial<Pick<PanelProfile, "targets" | "trackerProjects">>,
): void {
  const profile = panelProfile.parse({
    autonomy: "paused",
    decidedOn: "2026-01-01",
    decisionSource: "Change 123",
    approvers: { role: "admin", userIds: [] },
    windows: [],
    blackouts: [],
    targets: [
      { role: "staging", origin: "https://next.example.com", hosting: "control_panel", accessRef: "none" },
    ],
    branches: ["main"],
    trackerProjects: [],
    supervisor: "Operations",
    host: "Host",
    cdn: null,
    hazards: [],
    ...said,
  });
  db.insert(projectProfiles)
    .values({ projectName, profile, updatedAt: new Date(now()) })
    .run();
}

/** Those who speak to a panel in the tests of delivery pipelines: people at a page, and programs. */
export class Callers {
  constructor(
    private readonly app: ApiApp,
    /** An administrator at the panel's pages. */
    readonly cookie: string,
  ) {}

  readonly person: Send = (method, path, body) => this.as(this.cookie)(method, path, body);

  as =
    (cookie: string): Send =>
    (method, path, body) =>
      call(this.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });

  withKey =
    (token: string): Send =>
    (method, path, body) =>
      call(this.app, `/api/v1${path}`, { method, body, headers: { authorization: `Bearer ${token}` } });

  /** A key as somebody makes one in the panel. */
  async newKey(body: object = {}): Promise<Send> {
    const made = await this.person<CreatedApiKey>("POST", "/me/api-keys", {
      name: "robot",
      level: "write",
      ...body,
    });
    if (made.status !== 201) {
      throw new Error(`No key: ${JSON.stringify(made.body)}`);
    }
    return this.withKey(made.body.token);
  }

  /** The key of a delivery pipeline. */
  pipelineKey = (projects: readonly string[] = ["shop"], name = "courier"): Promise<Send> =>
    this.newKey({ name, projects, pipeline: true });

  /** The administrator's own session, as the command line keeps it on a computer, or the app on a phone. */
  async sessionToken(kind?: "mobile"): Promise<string> {
    const { body: started } = await call<CliLoginStarted>(this.app, "/api/v1/auth/cli/start", {
      method: "POST",
      body: { client: "laptop", kind },
    });
    await this.person("POST", `/auth/cli/requests/${started.userCode}/approve`, {
      currentPassword: TEST_PASSWORD,
    });
    const { body: session } = await call<CliLoginSession>(this.app, "/api/v1/auth/cli/token", {
      method: "POST",
      body: { deviceCode: started.deviceCode },
    });
    return session.token;
  }

  withSession =
    (token: string): Send =>
    (method, path, body) =>
      call(this.app, `/api/v1${path}`, { method, body, headers: { authorization: `Session ${token}` } });

  commandLine = async (): Promise<Send> => this.withSession(await this.sessionToken());
  phone = async (): Promise<Send> => this.withSession(await this.sessionToken("mobile"));

  async must<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const answer = await this.person<T>(method, path, body);
    if (answer.status >= 300) {
      throw new Error(`${method} ${path} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
    }
    return answer.body;
  }

  /** As a server where sites are prepared: they ask visitors for a password, which its panel knows. */
  readonly serverStages = () => this.must("PUT", "/server-purpose", { purpose: "staging" });
  /** The address that deploys a service for whoever knows its token. */
  async trigger(serviceName = "web"): Promise<() => Promise<CallResult<ActionEntry>>> {
    const { token } = await this.must<IssuedDeploymentTrigger>(
      "POST",
      `/projects/shop/services/${serviceName}/deployments/trigger/rotate`,
    );
    return () =>
      call(this.app, "/api/v1/deploy", { method: "POST", headers: { authorization: `Bearer ${token}` } });
  }

  /** A repository that tells a service of each push, with the signature it was given or without. */
  async repository(
    serviceName = "web",
  ): Promise<(signed?: "signed" | "unsigned") => Promise<CallResult<{ actionId?: string }>>> {
    const service = `/projects/shop/services/${serviceName}`;
    await this.must("PUT", `${service}/source`, {
      type: "git",
      url: "https://git.example.com/acme/shop.git",
      ref: "main",
      path: "/",
    });
    const { secret, webhook } = await this.must<IssuedDeploymentWebhook>(
      "POST",
      `${service}/deployments/webhook/rotate`,
    );
    let delivery = 0;
    return (signed = "signed") => {
      delivery += 1;
      const rawBody = JSON.stringify({
        ref: "refs/heads/main",
        after: `0123456789abcdef0123456789abcdef0123456${delivery}`,
        repository: { clone_url: "https://git.example.com/acme/shop.git" },
        sender: { login: "octocat" },
      });
      const signature = createHmac("sha256", secret as string)
        .update(rawBody)
        .digest("hex");
      return call(this.app, webhook.path, {
        method: "POST",
        rawBody,
        headers: {
          "x-github-event": "push",
          "x-github-delivery": `delivery-${delivery}`,
          "content-type": "application/json",
          ...(signed === "signed" ? { "x-hub-signature-256": `sha256=${signature}` } : {}),
        },
      });
    };
  }

  readonly turn = (on: boolean, quietHours: QuietHours | null = null) => this.save({ on, quietHours });
  readonly save = (change: SavePipelineRequest) => this.must("PUT", "/pipeline", change);
  readonly turnProject = (on: boolean, project = "shop") =>
    this.must<ProjectPipeline>("PUT", `/projects/${project}/pipeline`, { on });
  readonly declare = (service: string, environment: DeliveryEnvironment | null, project = "shop") =>
    this.must<ProjectPipeline>("PUT", `/projects/${project}/pipeline/services/${service}`, { environment });
  readonly pipeline = (project = "shop") =>
    this.must<ProjectPipeline>("GET", `/projects/${project}/pipeline`);
  readonly refusals = async (service: string, project = "shop") =>
    (await this.pipeline(project)).services.find(({ serviceName }) => serviceName === service)?.refusals;

  async ended(id: string): Promise<ActionEntry & { log: string }> {
    for (let attempt = 0; attempt < 3000; attempt += 1) {
      const { body } = await this.person<ActionEntry & { log: string }>("GET", `/actions/${id}`);
      if (ENDED.has(body.status)) {
        return body;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for the Action ${id}`);
  }

  /** Asks for something that becomes an Action, and waits for the end of it. */
  async done(path: string, body?: unknown, send: Send = this.person): Promise<ActionEntry & { log: string }> {
    const answer = await send<ActionEntry>("POST", path, body);
    if (answer.status !== 202) {
      throw new Error(`POST ${path} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
    }
    return this.ended(answer.body.id);
  }

  async deployed(service: string, image: string, more: object = {}): Promise<void> {
    await this.must("POST", "/projects/shop/services", { name: service, ...more });
    await this.must("PUT", `/projects/shop/services/${service}/source`, { image });
    const { status, error } = await this.done(`/projects/shop/services/${service}/deploy`);
    if (status !== "succeeded") {
      throw new Error(`${service} did not start: ${error}`);
    }
  }

  activity = async (type: string) =>
    (await this.must<ActionPage>("GET", `/actions?type=${type}&limit=100`)).items;
}

/** What a refusal says of itself, in the two words a program goes by. */
export const refusalOf = async (answer: Promise<CallResult<unknown>>): Promise<[number, string]> => {
  const result = await answer;
  return [result.status, result.status < 400 ? "accepted" : apiErrorOf(result).code];
};
