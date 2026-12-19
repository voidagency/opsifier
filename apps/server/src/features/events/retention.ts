import {
  dependencyReport,
  type EvidenceCategory,
  type EvidencePage,
  type EvidenceRetention,
  evidenceRetention,
} from "@opsifier/contract";
import { and, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { AppDeps } from "../../core/context";
import {
  branchAudits,
  branchInventories,
  dependencyEvidence,
  eventOutbox,
  eventSubscriptions,
  scenarioRuns,
  securityResults,
  securitySurveys,
  siteChecks,
  trackedSources,
} from "../../core/db/schema";
import { readWatchSettings, saveWatchSettings } from "../security-watch/repo";
import { requireProject } from "../services/service";
import { getSetting, putSetting } from "../system/repo";

const key = "evidence_retention";
export function retention(d: AppDeps): EvidenceRetention {
  const value = evidenceRetention.safeParse(getSetting(d.db, key));
  return {
    ...(value.success ? value.data : { checks: 400, dependencies: 400, executions: 400, deliveries: 400 }),
    surveys: readWatchSettings(d.db).retentionDays,
  };
}
export function configure(d: AppDeps, r: EvidenceRetention, actorEmail?: string) {
  const now = new Date(d.now());
  d.db.transaction((tx) => {
    saveWatchSettings(tx, { ...readWatchSettings(tx), retentionDays: r.surveys }, now);
    putSetting(tx, key, r, now);
  });
  d.actions.record({
    type: "events.retention",
    title: "Change evidence retention for this server",
    actorEmail,
  });
}
export function prune(d: AppDeps) {
  const days = retention(d);
  const cutoff = (n: number) => new Date(d.now() - n * 86400000);
  d.db
    .delete(siteChecks)
    .where(lt(siteChecks.createdAt, cutoff(days.checks)))
    .run();
  d.db
    .delete(eventOutbox)
    .where(and(isNull(eventOutbox.next), lt(eventOutbox.createdAt, cutoff(days.deliveries))))
    .run();
  d.db
    .delete(dependencyEvidence)
    .where(lt(dependencyEvidence.createdAt, cutoff(days.dependencies)))
    .run();
  d.db
    .delete(branchInventories)
    .where(lt(branchInventories.checkedAt, cutoff(days.dependencies)))
    .run();
  d.db
    .delete(branchAudits)
    .where(lt(branchAudits.checkedAt, cutoff(days.dependencies)))
    .run();
}
export function evidence(d: AppDeps, project: string, type: EvidenceCategory, after = 0): EvidencePage {
  const owner = requireProject(d, project);
  const cursor = sql<number>`rowid`,
    more = gt(cursor, after);
  const page = (rows: { cursor: number; value: unknown }[]) => {
    const jsonl = rows.map((r) => JSON.stringify(r.value)).join("\n") + (rows.length ? "\n" : "");
    return { jsonl, next: rows.length === 10 ? (rows.at(-1)?.cursor ?? null) : null };
  };
  switch (type) {
    case "checks":
      return page(
        d.db
          .select({ cursor, value: siteChecks.report })
          .from(siteChecks)
          .where(and(eq(siteChecks.projectName, project), more))
          .orderBy(cursor)
          .limit(10)
          .all(),
      );
    case "executions":
      return page(
        d.db
          .select({ cursor, value: scenarioRuns.data })
          .from(scenarioRuns)
          .where(
            and(
              eq(scenarioRuns.projectName, project),
              sql`${scenarioRuns.createdAt} >= ${owner.createdAt.getTime()}`,
              more,
            ),
          )
          .orderBy(cursor)
          .limit(10)
          .all(),
      );
    case "dependencies":
      return page(
        d.db
          .select({
            cursor,
            id: dependencyEvidence.id,
            serviceName: dependencyEvidence.serviceName,
            report: dependencyEvidence.report,
          })
          .from(dependencyEvidence)
          .where(and(eq(dependencyEvidence.projectName, project), more))
          .orderBy(cursor)
          .limit(10)
          .all()
          .map(({ cursor, id, serviceName: service, report }) => {
            const parsed = dependencyReport.safeParse(report);
            if (!parsed.success)
              return { cursor, value: { id, service, incomplete: true, unreadable: true, projects: [] } };
            const { checkedAt, projectsOmitted, simulated } = parsed.data;
            const projects = parsed.data.projects.map((p) => ({
              manager: p.manager,
              packages: p.packages.map((v) => ({ name: v.name, current: v.current })),
              advisories: p.advisories.map((v) => ({
                id: v.id,
                severity: v.severity,
                package: v.packageName,
              })),
              incomplete: p.problem !== null || p.advisoriesProblem !== null || p.omitted > 0,
            }));
            return {
              cursor,
              value: {
                id,
                service,
                checkedAt,
                simulated,
                projectsOmitted,
                projects,
                incomplete: projectsOmitted > 0 || projects.some((p) => p.incomplete),
              },
            };
          }),
      );
    case "inventory": {
      const position = sql<number>`${branchInventories}.rowid`;
      return page(
        d.db
          .select({ cursor: position, value: branchInventories, spec: trackedSources.spec })
          .from(branchInventories)
          .innerJoin(trackedSources, eq(trackedSources.id, branchInventories.sourceId))
          .where(and(eq(trackedSources.projectName, project), gt(position, after)))
          .orderBy(position)
          .limit(10)
          .all()
          .map(({ cursor, value, spec }) => ({
            cursor,
            value: {
              project,
              provider: spec.provider,
              repository: spec.repository,
              branch: spec.branch,
              ...value,
            },
          })),
      );
    }
    case "branches":
      return page(
        d.db
          .select({ cursor, value: { source: branchAudits.sourceId, audit: branchAudits.result } })
          .from(branchAudits)
          .where(
            and(
              inArray(
                branchAudits.sourceId,
                d.db
                  .select({ id: trackedSources.id })
                  .from(trackedSources)
                  .where(eq(trackedSources.projectName, project)),
              ),
              more,
            ),
          )
          .orderBy(cursor)
          .limit(10)
          .all(),
      );
    case "surveys":
      return page(
        d.db
          .select({
            cursor,
            value: {
              id: securitySurveys.id,
              status: securitySurveys.status,
              trigger: securitySurveys.trigger,
              at: securitySurveys.startedAt,
              counts: securitySurveys.counts,
              added: securitySurveys.newCount,
              fixed: securitySurveys.fixedCount,
            },
          })
          .from(securitySurveys)
          .where(and(eq(securitySurveys.projectName, project), more))
          .orderBy(cursor)
          .limit(10)
          .all(),
      );
    case "results":
      return page(
        d.db
          .select({ cursor, value: securityResults })
          .from(securityResults)
          .where(and(eq(securityResults.projectName, project), more))
          .orderBy(cursor)
          .limit(10)
          .all(),
      );
    case "deliveries":
      return page(
        d.db
          .select({ cursor, value: eventOutbox })
          .from(eventOutbox)
          .where(
            and(
              inArray(
                eventOutbox.subscriptionId,
                d.db
                  .select({ id: eventSubscriptions.id })
                  .from(eventSubscriptions)
                  .where(eq(eventSubscriptions.projectName, project)),
              ),
              more,
            ),
          )
          .orderBy(cursor)
          .limit(10)
          .all(),
      );
  }
}
