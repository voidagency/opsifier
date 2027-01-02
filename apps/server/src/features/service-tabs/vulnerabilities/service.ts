import type { ImageScanSummary, ImageScanWithFindings, ServiceVulnerabilities } from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { conflict, notFound } from "../../../core/errors";
import type { ServiceRecord } from "../../services/repo";
import { requireService, type ServiceTarget } from "../../services/service";
import { findScan, insertScan, listScans, toImageScan, toImageScanWithFindings } from "./repo";
import { databaseRepositories, readDatabaseState, scanImage, TRIVY_VERSION } from "./scanner";

export const SCAN_ACTION_TYPE = "service.scan";

type Unavailable = ServiceVulnerabilities["unavailable"];

/**
 * Apps and databases run one image each. A stack runs several, a box is somebody's workspace, and the image a
 * mailbox runs in is the panel's, which nobody changes from there.
 */
function unavailableFor(record: ServiceRecord): Unavailable {
  if (record.spec.compose !== null || record.spec.box !== null || record.spec.mailbox !== null) {
    return "not_supported";
  }
  return record.deployed === null ? "not_deployed" : null;
}

function refuse(reason: Unavailable): void {
  if (reason === "not_supported") {
    throw conflict("scan_not_supported", "Only apps and databases can be scanned for now.");
  }
  if (reason === "not_deployed") {
    throw conflict("service_not_deployed", "Deploy this service first: the scan reads the image it runs.");
  }
}

export async function readVulnerabilities(
  deps: AppDeps,
  target: ServiceTarget,
): Promise<ServiceVulnerabilities> {
  const record = requireService(deps, target);
  const scans = listScans(deps.db, target);
  const newest = scans[0] === undefined ? undefined : findScan(deps.db, target, scans[0].id);
  const database = await readDatabaseState(deps);
  return {
    unavailable: unavailableFor(record),
    runningImageId: record.deployed?.imageId ?? null,
    latest: newest === undefined ? null : toImageScanWithFindings(newest),
    scans: scans.map(toImageScan),
    database: {
      repository: databaseRepositories(deps).join(", "),
      downloadedAt: database?.downloadedAt?.toISOString() ?? null,
    },
  };
}

export function readScan(deps: AppDeps, target: ServiceTarget, id: string): ImageScanWithFindings {
  requireService(deps, target);
  const row = findScan(deps.db, target, id);
  if (row === undefined) {
    throw notFound("This scan does not exist, or is no longer kept.");
  }
  return toImageScanWithFindings(row);
}

function describe(summary: ImageScanSummary): string {
  if (summary.total === 0) {
    return "No known vulnerabilities in this image.";
  }
  const { critical, high, medium, low, unknown } = summary.bySeverity;
  return [
    `Found ${summary.total} known ${summary.total === 1 ? "vulnerability" : "vulnerabilities"}:`,
    `${critical} critical, ${high} high, ${medium} medium, ${low} low, ${unknown} unrated.`,
    `${summary.fixable} ${summary.fixable === 1 ? "has" : "have"} a fixed version.`,
  ].join(" ");
}

async function runScan(deps: AppDeps, target: ServiceTarget, ctx: ActionContext): Promise<void> {
  // What runs when the scan starts, which a deployment queued before it may have replaced.
  const record = requireService(deps, target);
  refuse(unavailableFor(record));
  const { deployed } = record;
  if (deployed === null) {
    return;
  }
  const outcome = await scanImage(deps, ctx, {
    ...target,
    image: deployed.image,
    imageId: deployed.imageId,
  });
  const { report } = outcome;
  insertScan(deps.db, {
    id: ctx.id,
    projectName: target.projectName,
    serviceName: target.serviceName,
    actionId: ctx.id,
    imageId: deployed.imageId,
    image: deployed.image,
    scannerVersion: report.scannerVersion ?? TRIVY_VERSION,
    databaseUpdatedAt: outcome.database?.updatedAt ?? null,
    os: report.os,
    javaSkipped: outcome.javaSkipped,
    simulated: outcome.simulated,
    summary: report.summary,
    findings: report.findings,
    omitted: report.omitted,
    scannedAt: new Date(deps.now()),
  });
  if (report.os?.endOfLife === true) {
    ctx.log(
      `${report.os.family} ${report.os.name} has reached its end of life: it gets no more security fixes.`,
    );
  }
  ctx.log(describe(report.summary));
}

/**
 * Queues a scan of the image the service runs. A scan already waiting for its turn on the service
 * does the work of this one too.
 */
export function enqueueScan(deps: AppDeps, target: ServiceTarget, actorEmail: string | undefined): ActionRow {
  refuse(unavailableFor(requireService(deps, target)));
  return deps.actions.enqueue({
    type: SCAN_ACTION_TYPE,
    title: `Scan ${target.projectName}/${target.serviceName} for vulnerabilities`,
    projectName: target.projectName,
    serviceName: target.serviceName,
    actorEmail,
    run: (ctx) => runScan(deps, target, ctx),
    join: (waiting) => waiting,
  });
}
