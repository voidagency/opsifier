import { createHash, createHmac } from "node:crypto";
import {
  type EventKind,
  type EventSubscription,
  type MaintenanceEvent,
  maintenanceEvent,
  type SubscriptionInput,
  type VulnerabilitySeverity,
} from "@opsifier/contract";
import { and, desc, eq, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { eventOutbox as queue, eventSubscriptions as subs } from "../../core/db/schema";
import { conflict, notFound } from "../../core/errors";
import { post } from "../notifications/senders";
import { atLeast, watchId } from "../security-watch/keys";
import { requireProject } from "../services/service";

const context = (project: string, spec: EventSubscription) =>
  "subscription:" +
  createHash("sha256")
    .update(JSON.stringify([project, spec]))
    .digest("hex");
const active = new WeakMap<AppDeps, { id: string; subscription: string; controller: AbortController }>();
const ongoing = new WeakSet<AppDeps>();
export const subscriptions = (d: AppDeps, project: string) =>
  d.db
    .select({ spec: subs.spec })
    .from(subs)
    .where(eq(subs.projectName, project))
    .all()
    .map((r) => r.spec);
export function subscribe(d: AppDeps, project: string, body: SubscriptionInput, actorEmail?: string) {
  requireProject(d, project);
  if (subscriptions(d, project).length >= 25)
    throw conflict("subscription_limit", "Remove an unused subscription first.");
  const { endpoint, secret, ...filter } = body;
  const spec = { id: watchId(), host: new URL(endpoint).hostname, ...filter };
  const sealed = d.secrets.seal(JSON.stringify({ endpoint, secret }), context(project, spec));
  d.db.insert(subs).values({ id: spec.id, projectName: project, spec, sealed }).run();
  d.actions.record({
    type: "events.subscribe",
    projectName: project,
    title: "Subscribe " + spec.id,
    actorEmail,
  });
  return spec;
}
export function unsubscribe(d: AppDeps, project: string, id: string, actorEmail?: string) {
  const row = d.db
    .delete(subs)
    .where(and(eq(subs.projectName, project), eq(subs.id, id)))
    .returning({ id: subs.id })
    .get();
  if (!row) throw notFound("Subscription not found.");
  const job = active.get(d);
  if (job?.subscription === id) job.controller.abort();
  d.actions.record({
    type: "events.unsubscribe",
    projectName: project,
    title: "Unsubscribe " + id,
    actorEmail,
  });
}
function ids(d: AppDeps, project: string) {
  return d.db.select({ id: subs.id }).from(subs).where(eq(subs.projectName, project));
}
export function deliveries(d: AppDeps, project: string) {
  return d.db
    .select()
    .from(queue)
    .where(inArray(queue.subscriptionId, ids(d, project)))
    .orderBy(desc(queue.createdAt))
    .limit(100)
    .all()
    .map(({ id, subscriptionId, event, attempts, next, sentAt }) => ({
      id,
      subscriptionId,
      event,
      attempts,
      next: next?.toISOString() ?? null,
      sentAt: sentAt?.toISOString() ?? null,
      state: sentAt ? ("sent" as const) : next ? ("pending" as const) : ("failed" as const),
    }));
}
export function resend(d: AppDeps, project: string, id: string, actorEmail?: string) {
  if (active.get(d)?.id === id) throw conflict("sending", "Delivery is in progress.");
  const row = d.db
    .update(queue)
    .set({ next: new Date(d.now()), sentAt: null, attempts: 0 })
    .where(and(eq(queue.id, id), inArray(queue.subscriptionId, ids(d, project))))
    .returning({ id: queue.id })
    .get();
  if (!row) throw notFound("Delivery not found.");
  d.actions.record({ type: "events.resend", projectName: project, title: "Retry " + id, actorEmail });
}
const safe = (s: string) =>
  /^[A-Za-z0-9@_+./:-]{1,214}$/.test(s) &&
  !/(token|secret|password|github_pat|gh[pousr]_|:\/\/|[A-Za-z0-9_+-]{48})/i.test(s);
function evidencePath(
  type: EventKind,
  project: string,
  service: string | null,
  data: MaintenanceEvent["data"],
) {
  const base = `/api/v1/projects/${project}`;
  if (data.run) return `${base}/executions/${encodeURIComponent(data.run)}/evidence`;
  const reference = encodeURIComponent(data.reference);
  if (type.startsWith("checks.") && data.mode) return `${base}/checks?reference=${reference}`;
  if (type.startsWith("vulnerability.")) {
    if (!data.source) return `${base}/security`;
    const list = data.status === "exception_ended" ? "exceptions" : "history";
    return `${base}/tracked-branches/${encodeURIComponent(data.source)}/${list}?reference=${reference}`;
  }
  if (type === "schedule.missed") {
    return service ? `${base}/services/${encodeURIComponent(service)}/scripts` : `${base}/security/surveys`;
  }
  return `/api/v1/actions/${reference}`;
}
export function emit(
  d: AppDeps,
  type: EventKind,
  project: string,
  service: string | null,
  data: MaintenanceEvent["data"],
  severity: VulnerabilitySeverity | null = null,
) {
  try {
    const receivers = subscriptions(d, project).filter(
      (s) => s.types.includes(type) && (!severity || atLeast(severity, s.minimum)),
    );
    if (!receivers.length) return;
    const clean = Object.fromEntries(
      Object.entries(data).filter(
        ([key, value]) =>
          typeof value === "string" &&
          (key === "pull"
            ? /^https:\/\/(github\.com|bitbucket\.org)\/[\w.-]+\/[\w.-]+\/(pull|pull-requests)\/\d+$/.test(
                value,
              )
            : safe(value)),
      ),
    );
    if (!clean.reference) throw Error();
    const evidence = evidencePath(type, project, service, { ...clean, reference: clean.reference });
    const id = createHash("sha256")
      .update(JSON.stringify([type, project, service, data, severity]))
      .digest("hex");
    const now = new Date(d.now());
    const event = maintenanceEvent.parse({
      version: 1,
      id,
      type,
      project,
      service,
      at: now.toISOString(),
      severity,
      evidence,
      data: clean,
    });
    d.db
      .insert(queue)
      .values(
        receivers.map((s) => ({
          id: watchId(),
          subscriptionId: s.id,
          eventId: id,
          event,
          next: now,
          createdAt: now,
        })),
      )
      .onConflictDoNothing()
      .run();
  } catch {
    d.logger.warn("Could not queue a maintenance event.");
  }
}
export function sign(body: string, key: string) {
  return "sha256=" + createHmac("sha256", key).update(body).digest("hex");
}
export type Receiver = (
  url: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<number>;
const deliver: Receiver = async (url, body, headers, signal) =>
  (await post(url, body, headers, { allowPrivate: false, telegramApi: "" }, signal)).status;
const delays = [60000, 300000, 1800000, 7200000, 43200000];
export function stop(d: AppDeps) {
  active.get(d)?.controller.abort();
}
export async function drain(d: AppDeps, send: Receiver = deliver) {
  if (ongoing.has(d) || (d.tools.kind === "fake" && send === deliver)) return;
  ongoing.add(d);
  try {
    const entry = d.db
      .select({ row: queue, sub: subs })
      .from(queue)
      .innerJoin(subs, eq(queue.subscriptionId, subs.id))
      .where(lte(queue.next, new Date(d.now())))
      .orderBy(queue.next, queue.id)
      .limit(1)
      .get();
    if (!entry) return;
    const { row, sub } = entry;
    const controller = new AbortController();
    active.set(d, { controller, id: row.id, subscription: sub.id });
    let ok = false;
    try {
      const data = z
        .object({ endpoint: z.string(), secret: z.string() })
        .parse(JSON.parse(d.secrets.unseal(sub.sealed, context(sub.projectName, sub.spec))));
      const body = JSON.stringify(row.event);
      const code = await send(
        data.endpoint,
        body,
        { "x-opsifier-signature": sign(body, data.secret), "x-opsifier-event": row.eventId },
        AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      );
      ok = code >= 200 && code < 300;
    } catch {
      /* Never store a response or a transport error. */
    }
    const delay = delays[row.attempts];
    if (!controller.signal.aborted)
      d.db
        .update(queue)
        .set({
          attempts: row.attempts + 1,
          next: ok || delay === undefined ? null : new Date(d.now() + delay),
          sentAt: ok ? new Date(d.now()) : null,
        })
        .where(eq(queue.id, row.id))
        .run();
  } finally {
    active.delete(d);
    ongoing.delete(d);
  }
}
