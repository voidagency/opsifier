import type { ActionEntry, CreatedApiKey, Sandbox, SandboxModel, SandboxRules } from "@opsifier/contract";
import { expect } from "vitest";
import { type ActionRow, runAs } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { backupRestores, logCursors, logEntries } from "../../core/db/schema";
import { type CallResult, call, type TestContext } from "../../testing/harness";
import { insertRestore } from "../backups/repo";
import { sweepNow } from "../project-expiry/service";
import { findSandbox } from "./repo";
import { settleSandboxes } from "./service";

export type Send = <T = unknown>(path: string, method?: string, body?: unknown) => Promise<CallResult<T>>;

/** Whoever holds a key, as a program that asks. */
export const holder =
  (context: TestContext, token: string): Send =>
  (path, method = "GET", body) =>
    call(context.app, `/api/v1${path}`, { method, body, headers: { authorization: `Bearer ${token}` } });

/** Turns sandboxes on, lets one project be copied, and makes a key for it. */
export async function letMake(
  { context, api }: { context: TestContext; api: Send },
  model: string,
  rules: Partial<SandboxRules> = {},
): Promise<Send> {
  expect((await api("/sandboxes/settings", "PUT", { on: true, ...rules })).status).toBe(200);
  const chosen = await api<SandboxModel>(`/sandboxes/models/${model}`, "PUT", {});
  expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
  return holder(context, await sandboxKey(api, [model]));
}

export async function sandboxKey(api: Send, models: readonly string[], name = "tries"): Promise<string> {
  const made = await api<CreatedApiKey>("/me/api-keys", "POST", { name, sandboxModels: models });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.token;
}

/** Waits for something to be so, for as long as the simulated Docker takes to do anything at all. */
export async function eventually<T>(read: () => Promise<T> | T, isSo: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 1500; attempt += 1) {
    const value = await read();
    if (isSo(value)) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return read();
}

/** Asks for a sandbox, and waits until it is one or can't be. */
export async function sandboxOnceMade(send: Send, body: Record<string, unknown>): Promise<Sandbox> {
  const asked = await send<Sandbox>("/sandboxes", "POST", body);
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  const { id } = asked.body;
  return eventually(
    async () => (await send<Sandbox>(`/sandboxes/${id}`)).body,
    ({ state }) => state !== "making",
  );
}

/** Goes on with every removal until the sandbox is gone, as the minutes do. */
export async function untilGone(context: TestContext, id: string): Promise<void> {
  await eventually(
    async () => {
      await sweepNow(context.deps);
      settleSandboxes(context.deps);
      return findSandbox(context.deps.db, id);
    },
    (row) => row === undefined || row.endedAt !== null,
  );
}

/** Something that goes on in a project until it is told to stop, begun by a program of sandboxes or by a person. */
export function endless(
  deps: Pick<AppDeps, "actions">,
  projectName: string,
  by: "program" | "person" = "program",
): ActionRow {
  const source =
    by === "program"
      ? { origin: "api_key" as const, detail: "tries", sandbox: true }
      : { origin: "session" as const, actorEmail: "somebody@example.com" };
  return runAs(source, () =>
    deps.actions.enqueue({
      type: "service.script",
      title: `Go on for ever, for a ${by}`,
      projectName,
      serviceName: "web",
      run: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    }),
  );
}

/** What the services of these projects leave in the panel's own books: a line they printed, a file put in one. */
export function leaveTraces({ db, now }: Pick<AppDeps, "db" | "now">, projects: readonly string[]): void {
  for (const projectName of projects) {
    const line = { projectName, serviceName: "web", at: now(), line: `printed in ${projectName}` };
    db.insert(logEntries)
      .values({ ...line, stream: "stdout", level: "info" })
      .run();
    db.insert(logCursors)
      .values({ projectName, serviceName: "web", lastAt: new Date(now()).toISOString() })
      .onConflictDoNothing()
      .run();
    insertRestore(db, {
      id: `put-in-${projectName}`,
      projectName,
      serviceName: "web",
      kind: "volume",
      scope: "volume",
      imported: true,
      storageProviderName: "",
      sourcePath: "site.zip",
      volumeName: "files",
      status: "succeeded",
      phase: "done",
      createdAt: new Date(now()),
    });
  }
}

/** The projects of which each of those books still has something. */
export const tracesLeft = ({ db }: Pick<AppDeps, "db">): Record<string, string[]> => {
  const projects = (rows: readonly { projectName: string }[]) =>
    [...new Set(rows.map(({ projectName }) => projectName))].sort();
  return {
    lines: projects(db.select().from(logEntries).all()),
    cursors: projects(db.select().from(logCursors).all()),
    restores: projects(db.select().from(backupRestores).all()),
  };
};

export type { ActionEntry };
