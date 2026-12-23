import type {
  BranchAudit,
  BranchException,
  CreateWatchExceptionRequest,
  InventoryMatch,
  InventoryPackage,
  PackageFinding,
  TrackBranchRequest,
  TrackedBranch,
} from "@opsifier/contract";
import { and, desc, eq, lt, lte } from "drizzle-orm";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { branchAudits, branchExclusions, branchInventories, trackedSources } from "../../core/db/schema";
import { badRequest, conflict, notFound } from "../../core/errors";
import { Lane } from "../../core/lane";
import { emit } from "../events/outbox";
import { retention } from "../events/retention";
import { emitEvent } from "../notifications/service";
import { assertScanCapacity } from "../security-watch/capacity";
import { atLeast, diffKeys, watchId, watchKey } from "../security-watch/keys";
import { noteNews } from "../security-watch/news";
import { readWatchSettings } from "../security-watch/repo";
import { requireProject } from "../services/service";
import { matches } from "./audit";
import { catalogFindings, sourceEnabled } from "./catalogs";
import { auditPair } from "./runner";
import { readBranch, readManifest } from "./source";

type Source = typeof trackedSources.$inferSelect;
const DAY = 86400000;
const lanes = new WeakMap<AppDeps, Lane>();
const active = new WeakMap<AppDeps, Map<string, Set<AbortController>>>();

/** An audit, manifest reads and a publication may share the same source. */
export function registerBranchUse(deps: AppDeps, id: string, controller: AbortController) {
  const byId = active.get(deps) ?? new Map<string, Set<AbortController>>();
  active.set(deps, byId);
  const uses = byId.get(id) ?? new Set<AbortController>();
  byId.set(id, uses);
  uses.add(controller);
  return () => {
    uses.delete(controller);
    if (!uses.size) byId.delete(id);
  };
}

function checkedRead(deps: AppDeps, source: Source, request: typeof fetch): typeof fetch {
  return (url, options) => {
    options?.signal?.throwIfAborted();
    if (
      Date.parse(source.spec.expiresAt) <= deps.now() ||
      !deps.db
        .select({ id: trackedSources.id })
        .from(trackedSources)
        .where(and(eq(trackedSources.id, source.id), eq(trackedSources.projectName, source.projectName)))
        .get()
    )
      throw badRequest("unavailable", "Cannot read this branch.");
    return request(url, options);
  };
}
const purpose = (id: string, project: string, identity: string) =>
  JSON.stringify(["dependency-watch", id, project, identity]);
const key = (p: PackageFinding) =>
  watchKey("dependencies", p.advisory, p.name, p.version, JSON.stringify([p.manager, p.directory]));
const label = (source: Source) => `${source.projectName}: ${source.spec.repository}@${source.spec.branch}`;

export function sources(deps: AppDeps, project?: string) {
  return deps.db
    .select()
    .from(trackedSources)
    .where(project === undefined ? undefined : eq(trackedSources.projectName, project))
    .all();
}
export function sourceOf(deps: AppDeps, project: string, id: string) {
  const row = deps.db
    .select()
    .from(trackedSources)
    .where(and(eq(trackedSources.id, id), eq(trackedSources.projectName, project)))
    .get();
  if (!row) throw notFound("This tracked branch does not exist.");
  return row;
}
export async function branchManifest(
  deps: AppDeps,
  project: string,
  id: string,
  request: typeof fetch = fetch,
  controller = new AbortController(),
) {
  const source = sourceOf(deps, project, id);
  const remaining = Date.parse(source.spec.expiresAt) - deps.now();
  if (remaining <= 0 || (deps.tools.kind === "fake" && request === fetch))
    throw badRequest("unavailable", "Cannot read this branch.");
  const token = source.sealedToken
    ? deps.secrets.unseal(source.sealedToken, purpose(id, project, source.identity))
    : null;
  const release = registerBranchUse(deps, id, controller);
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(60000, remaining))]);
    const result = await readManifest(source.spec, token, signal, checkedRead(deps, source, request));
    signal.throwIfAborted();
    sourceOf(deps, project, id);
    if (Date.parse(source.spec.expiresAt) <= deps.now()) throw badRequest("expired", "Read access expired.");
    return result;
  } finally {
    release();
  }
}
export function view(source: Source): TrackedBranch {
  return {
    ...source.spec,
    id: source.id,
    projectName: source.projectName,
    privateAccess: !!source.sealedToken,
    commit: source.commit,
    checkedAt: source.checkedAt?.toISOString() ?? null,
    packageCount: source.inventory.length,
    error: source.error,
    findings: source.findings,
  };
}
export function track(deps: AppDeps, project: string, request: TrackBranchRequest, actorEmail?: string) {
  requireProject(deps, project);
  const { token, ...spec } = request;
  const duration = Date.parse(spec.expiresAt) - deps.now();
  if (duration <= 0 || duration > 365 * DAY)
    throw badRequest("invalid_expiry", "Choose an expiry within one year.");
  const identity = JSON.stringify([spec.provider, spec.repository.toLowerCase(), spec.branch]);
  const id = watchId();
  const row = deps.db
    .insert(trackedSources)
    .values({
      id,
      projectName: project,
      identity,
      spec,
      inventory: [],
      findings: [],
      sealedToken: token ? deps.secrets.seal(token, purpose(id, project, identity)) : null,
    })
    .onConflictDoNothing()
    .returning()
    .get();
  if (!row) throw conflict("already_tracked", "This branch is already tracked.");
  deps.actions.record({
    type: "dependencies.track",
    projectName: project,
    title: `Track ${label(row)} until ${spec.expiresAt}`,
    actorEmail,
  });
  return view(row);
}
export function untrack(deps: AppDeps, project: string, id: string, actorEmail?: string) {
  const row = sourceOf(deps, project, id);
  deps.db.delete(trackedSources).where(eq(trackedSources.id, id)).run();
  for (const controller of active.get(deps)?.get(id) ?? []) controller.abort();
  deps.actions.record({
    type: "dependencies.untrack",
    projectName: project,
    title: `Stop tracking ${label(row)}`,
    actorEmail,
  });
}

export function inventory(deps: AppDeps, name: string, range?: string, commit?: string): InventoryMatch[] {
  const items: InventoryMatch[] = [];
  const rows = commit
    ? deps.db
        .select({
          projectName: trackedSources.projectName,
          spec: trackedSources.spec,
          current: trackedSources.commit,
          error: trackedSources.error,
          commit: branchInventories.commit,
          checkedAt: branchInventories.checkedAt,
          inventory: branchInventories.inventory,
        })
        .from(branchInventories)
        .innerJoin(trackedSources, eq(trackedSources.id, branchInventories.sourceId))
        .where(eq(branchInventories.commit, commit))
        .all()
    : deps.db
        .select({
          projectName: trackedSources.projectName,
          spec: trackedSources.spec,
          current: trackedSources.commit,
          error: trackedSources.error,
          commit: trackedSources.commit,
          checkedAt: trackedSources.checkedAt,
          inventory: trackedSources.inventory,
        })
        .from(trackedSources)
        .all();
  for (const source of rows) {
    if (!source.commit || !source.checkedAt) continue;
    const { provider, repository, branch, expiresAt } = source.spec;
    for (const p of source.inventory) {
      if (p.name !== name) continue;
      const match = range ? matches(p.manager, range, p.version) : true;
      if (match === null)
        throw badRequest(
          "unknown_range",
          "Cannot compare this range with every installed version. Search without the range.",
        );
      if (match)
        items.push({
          ...p,
          projectName: source.projectName,
          provider,
          repository,
          branch,
          commit: source.commit,
          checkedAt: source.checkedAt.toISOString(),
          stale: source.current !== source.commit || !!source.error || Date.parse(expiresAt) <= deps.now(),
        });
    }
  }
  return items;
}
export function history(deps: AppDeps, id: string, reference?: string) {
  return deps.db
    .select()
    .from(branchAudits)
    .where(
      and(
        eq(branchAudits.sourceId, id),
        reference === undefined ? undefined : eq(branchAudits.id, reference),
      ),
    )
    .orderBy(desc(branchAudits.checkedAt))
    .limit(400)
    .all()
    .map((row) => row.result);
}
export function exceptions(deps: AppDeps, id: string, reference?: string) {
  return deps.db
    .select()
    .from(branchExclusions)
    .where(
      and(
        eq(branchExclusions.sourceId, id),
        reference === undefined ? undefined : eq(branchExclusions.id, reference),
      ),
    )
    .all()
    .map((row) => row.entry);
}
function covered(deps: AppDeps, id: string) {
  return new Set(
    exceptions(deps, id)
      .filter((e) => !e.endedAt && Date.parse(e.endsAt) > deps.now())
      .map((e) => key(e.finding)),
  );
}

export function except(
  deps: AppDeps,
  source: Source,
  input: CreateWatchExceptionRequest,
  actorEmail?: string,
) {
  const endsAt = new Date(input.endsAt.length === 10 ? `${input.endsAt}T23:59:59.999Z` : input.endsAt);
  if (endsAt.getTime() <= deps.now() || endsAt.getTime() > deps.now() + 365 * DAY)
    throw badRequest("invalid_expiry", "Choose an expiry within one year.");
  const found = source.findings.filter(
    (p) =>
      p.advisory === input.advisory &&
      (!input.packageName || input.packageName === p.name) &&
      (!input.installedVersion || input.installedVersion === p.version) &&
      (!input.location || input.location === p.directory),
  );
  if (!found.length) throw notFound("No matching finding on this branch.");
  const entries: BranchException[] = found.map((finding) => ({
    id: watchId(),
    finding,
    kind: input.kind,
    reason: input.reason,
    createdAt: new Date(deps.now()).toISOString(),
    endsAt: endsAt.toISOString(),
    endedAt: null,
  }));
  deps.db.transaction((tx) => {
    for (const entry of entries)
      tx.insert(branchExclusions).values({ id: entry.id, sourceId: source.id, entry, endsAt }).run();
  });
  deps.actions.record({
    type: "dependencies.exception",
    projectName: source.projectName,
    title: `Except ${input.advisory} on ${label(source)} until ${endsAt.toISOString()}`,
    actorEmail,
  });
  return entries;
}
export function endException(deps: AppDeps, source: Source, id: string, actorEmail?: string) {
  const entry = exceptions(deps, source.id).find((e) => e.id === id);
  if (!entry) throw notFound("This exception does not exist.");
  if (!entry.endedAt && Date.parse(entry.endsAt) > deps.now()) {
    const endsAt = new Date(deps.now());
    entry.endedAt = endsAt.toISOString();
    deps.db.update(branchExclusions).set({ entry, endsAt }).where(eq(branchExclusions.id, id)).run();
    deps.actions.record({
      type: "dependencies.exception",
      projectName: source.projectName,
      title: `End exception ${id} on ${label(source)}`,
      actorEmail,
    });
  }
  return entry;
}
function announce(
  deps: AppDeps,
  source: Source,
  id: string,
  findings: PackageFinding[],
  change: "new" | "fixed" | "exception_ended",
) {
  const fixed = change === "fixed";
  const excluded = covered(deps, source.id);
  const threshold = readWatchSettings(deps.db).alertSeverity;
  const shown = findings.filter((p) => atLeast(p.severity, threshold) && (fixed || !excluded.has(key(p))));
  for (const v of findings)
    if (fixed || !excluded.has(key(v)))
      emit(
        deps,
        fixed ? "vulnerability.fixed" : "vulnerability.new",
        source.projectName,
        null,
        {
          reference: id,
          source: source.id,
          advisory: v.advisory,
          package: v.name,
          version: v.version,
          ...(change === "exception_ended" ? { status: change } : {}),
        },
        v.severity,
      );
  if (!shown.length) return;
  if (change === "exception_ended")
    emitEvent(deps, {
      id: `tracked:${id}:new`,
      name: "vulnerabilityNew",
      title: `${shown.length} ${shown.length === 1 ? "counts" : "count"} again on ${label(source)}: ${
        shown.length === 1 ? "its exception" : "their exceptions"
      } ended`,
      body: shown
        .slice(0, 15)
        .map((p) => `${p.severity} ${p.advisory} ${p.name} ${p.version} (${p.directory})`)
        .join("\n"),
    });
  else
    noteNews(deps, {
      kind: change,
      projectName: source.projectName,
      place: label(source),
      findings: shown.map((p) => ({
        key: key(p),
        advisory: p.advisory,
        packageName: p.name,
        installedVersion: p.version,
        fixedVersion: p.fix,
        severity: p.severity,
      })),
    });
}

export function maintainTracked(deps: AppDeps, prune: boolean) {
  const now = new Date(deps.now());
  const due = deps.db
    .select()
    .from(branchExclusions)
    .where(and(eq(branchExclusions.announced, false), lte(branchExclusions.endsAt, now)))
    // A delayed sweep can cover several expiries. The latest one ended the effective coverage.
    .orderBy(desc(branchExclusions.endsAt), desc(branchExclusions.id))
    .all();
  const seen = new Set<string>();
  for (const row of due) {
    deps.db.update(branchExclusions).set({ announced: true }).where(eq(branchExclusions.id, row.id)).run();
    const identity = JSON.stringify([row.sourceId, key(row.entry.finding)]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const source = deps.db.select().from(trackedSources).where(eq(trackedSources.id, row.sourceId)).get();
    if (source)
      announce(
        deps,
        source,
        row.id,
        source.findings.filter((p) => key(p) === key(row.entry.finding)),
        "exception_ended",
      );
  }
  if (prune) {
    const before = new Date(deps.now() - retention(deps).dependencies * DAY);
    deps.db.delete(branchInventories).where(lt(branchInventories.checkedAt, before)).run();
    deps.db.delete(branchAudits).where(lt(branchAudits.checkedAt, before)).run();
    deps.db.delete(branchExclusions).where(lt(branchExclusions.endsAt, before)).run();
  }
}
function save(
  deps: AppDeps,
  source: Source,
  id: string,
  commit: string,
  inventory: InventoryPackage[],
  findings: PackageFinding[],
  databaseAt: string,
) {
  const old = new Map(source.findings.map((p) => [key(p), p]));
  const current = new Map(findings.map((p) => [key(p), p]));
  const changes = diffKeys(new Set(old.keys()), new Set(current.keys()), false);
  const checkedAt = new Date(deps.now());
  const result: BranchAudit = {
    id,
    commit,
    checkedAt: checkedAt.toISOString(),
    databaseAt,
    added: changes.added.map((k) => current.get(k) as PackageFinding),
    fixed: changes.removed
      .map((k) => old.get(k) as PackageFinding)
      .filter((f) => sourceEnabled(deps.config.advisorySources, f.advisory)),
    unchanged: changes.kept.length,
  };
  deps.db.transaction((tx) => {
    tx.update(trackedSources)
      .set({ commit, checkedAt, inventory, findings: [...current.values()], error: null })
      .where(eq(trackedSources.id, source.id))
      .run();
    tx.insert(branchInventories)
      .values({ sourceId: source.id, commit, inventory, checkedAt })
      .onConflictDoUpdate({
        target: [branchInventories.commit, branchInventories.sourceId],
        set: { inventory, checkedAt },
      })
      .run();
    tx.insert(branchAudits).values({ id, sourceId: source.id, result, checkedAt }).run();
  });
  if (source.commit !== null) {
    announce(deps, source, id, result.added, "new");
    announce(deps, source, id, result.fixed, "fixed");
  }
  return result;
}

export async function auditBranch(deps: AppDeps, project: string, id: string, ctx: ActionContext) {
  const lane = lanes.get(deps) ?? new Lane();
  lanes.set(deps, lane);
  return lane.run(
    ctx.signal,
    () => ctx.log("Waiting for the previous dependency audit."),
    async () => {
      const source = sourceOf(deps, project, id);
      const controller = new AbortController();
      const release = registerBranchUse(deps, id, controller);
      let reason = "The read grant for this branch expired.";
      try {
        const remaining = Date.parse(source.spec.expiresAt) - deps.now();
        if (remaining <= 0) throw new Error(reason);
        const signal = AbortSignal.any([
          ctx.signal,
          controller.signal,
          AbortSignal.timeout(Math.min(remaining, 30 * 60_000)),
        ]);
        reason = "The repository or one of its declared files could not be read.";
        assertScanCapacity(deps);
        const token = source.sealedToken
          ? deps.secrets.unseal(source.sealedToken, purpose(id, project, source.identity))
          : null;
        ctx.log(`Reading ${label(source)}.`);
        const { commit, pairs } = await readBranch(
          source.spec,
          token,
          signal,
          deps.tools.kind === "fake"
            ? async () => {
                throw new Error("No repository access in simulation.");
              }
            : checkedRead(deps, source, fetch),
        );
        ctx.log(`Reading lockfiles at ${commit}.`);
        const inventory: InventoryPackage[] = [];
        const findings: PackageFinding[] = [];
        let databaseAt = new Date(deps.now()).toISOString();
        for (const pair of pairs) {
          signal.throwIfAborted();
          reason = `The ${pair.root.manager} audit failed. Check the lockfile, scanner and registry.`;
          const result = await auditPair(deps, { ...ctx, signal }, pair);
          if (result.databaseAt < databaseAt) databaseAt = result.databaseAt;
          inventory.push(...result.packages);
          findings.push(...result.findings);
        }
        reason = "Could not evaluate the configured advisory catalogs. Check the files and version ranges.";
        const extra = await catalogFindings(deps.config, inventory, signal);
        for (const finding of extra) findings.push(finding);
        signal.throwIfAborted();
        if (Date.parse(source.spec.expiresAt) <= deps.now()) throw new Error("Expired");
        reason = "The audit could not be recorded.";
        const result = save(deps, source, watchId(), commit, inventory, findings, databaseAt);
        ctx.log(
          `${inventory.length} packages, ${result.added.length} new findings and ${result.fixed.length} fixed.`,
        );
        return { ...result, findings };
      } catch {
        if (!ctx.signal.aborted && !controller.signal.aborted) {
          deps.db.update(trackedSources).set({ error: reason }).where(eq(trackedSources.id, id)).run();
          emit(deps, "deps.check.failed", source.projectName, null, { reference: ctx.id, source: id });
          noteNews(deps, {
            kind: "check_failed",
            projectName: source.projectName,
            place: label(source),
            reason,
          });
        }
        throw new Error(reason);
      } finally {
        release();
      }
    },
  );
}
