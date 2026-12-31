import type { ServiceRef } from "@opsifier/client";
import {
  foundNothingToRead,
  MAX_WATCH_HISTORY,
  type ProjectVulnerabilities,
  type ProjectWatch,
  readingsOf,
  type SecurityOverview,
  type SilentServers,
  VULNERABILITY_SEVERITIES,
  type VulnerabilitySeverity,
  type WatchDiff,
  type WatchException,
  type WatchedService,
  type WatchFinding,
  type WatchHistory,
  type WatchSource,
  type WatchSurvey,
  watchSources,
} from "@opsifier/contract";
import { formatTime, renderTable } from "./format";
import type { MessageKey } from "./messages";
import { warnLeftOut } from "./nodes";
import {
  type Command,
  type CommandContext,
  detachOption,
  type Form,
  label,
  oneArgument,
  onlyService,
  positiveInteger,
  queued,
  runForm,
  serviceBefore,
  textFlag,
  usage,
} from "./shared";
import { waitForAction, workText } from "./wait";

/**
 * The security watch from a terminal: what each scan and check found over time, the gap between two,
 * the exceptions, and the state of every project.
 */

/** Enough to act on at a terminal. JSON holds everything. */
const SHOWN_ROWS = 20;
const MAX_REASON_CHARS = 48;

const shortened = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** The day of a moment, in UTC: exceptions end at the end of a day there. */
const dayOf = (iso: string | null): string => (iso === null ? "-" : iso.slice(0, 10));

const hourOf = (hour: number): string => `${String(hour).padStart(2, "0")}:00`;

function sourceFrom(context: CommandContext): WatchSource | undefined {
  const value = textFlag(context, "source");
  if (value === undefined) {
    return undefined;
  }
  if (!(watchSources as readonly string[]).includes(value)) {
    throw usage(context.t("usage.watchSource", { value }));
  }
  return value as WatchSource;
}

function limitFrom(context: CommandContext): number | undefined {
  const value = textFlag(context, "limit");
  return value === undefined ? undefined : Math.min(positiveInteger(context, value), MAX_WATCH_HISTORY);
}

const sourceText = (context: CommandContext, source: WatchSource) => context.t(`watch.source.${source}`);

function exceptionState(exception: WatchException): MessageKey {
  if (exception.active) {
    return "watch.state.active";
  }
  return exception.endedAt === null ? "watch.state.over" : "watch.state.ended";
}

/** The worst first, then by advisory, so that two runs list the same findings the same way. */
function worstFirst(findings: readonly WatchFinding[]): WatchFinding[] {
  const rank = (finding: WatchFinding) => VULNERABILITY_SEVERITIES.indexOf(finding.severity);
  return [...findings].sort(
    (a, b) =>
      rank(a) - rank(b) || a.advisory.localeCompare(b.advisory) || a.packageName.localeCompare(b.packageName),
  );
}

function findingsTable(context: CommandContext, findings: readonly WatchFinding[], limit: number): string[] {
  const { t, styles } = context;
  const shown = worstFirst(findings).slice(0, limit);
  const rest = findings.length - shown.length;
  return [
    renderTable(
      [
        t("col.severity"),
        t("col.advisory"),
        t("col.package"),
        t("col.installed"),
        t("col.fixedIn"),
        t("col.location"),
        t("col.note"),
      ],
      shown.map((finding) => [
        t(`severity.${finding.severity}`),
        finding.advisory,
        finding.packageName,
        finding.installedVersion === "" ? "-" : finding.installedVersion,
        finding.fixedVersion ?? "-",
        finding.location,
        finding.exception === null ? "" : t("watch.excepted"),
      ]),
    ),
    ...(rest > 0 ? [styles.dim(t("scan.more", { count: rest, limit: findings.length }))] : []),
  ];
}

function historyText(context: CommandContext, target: ServiceRef, document: WatchHistory): string {
  const { t, styles } = context;
  if (document.items.length === 0) {
    return t("watch.historyNone", { target: label(target) });
  }
  return [
    t("watch.historyHeading", { target: label(target) }),
    "",
    renderTable(
      [
        t("col.date"),
        t("col.source"),
        t("col.total"),
        t("col.new"),
        t("col.fixed"),
        t("col.critical"),
        t("col.high"),
        t("col.database"),
        t("col.id"),
        t("col.note"),
      ],
      document.items.map((result) => [
        formatTime(result.at),
        sourceText(context, result.source),
        String(result.total),
        String(result.new),
        String(result.fixed),
        String(result.counts.critical),
        String(result.counts.high),
        dayOf(result.databaseUpdatedAt),
        result.id,
        result.partial ? t("watch.partial") : "",
      ]),
    ),
    ...(document.nextCursor === null ? [] : [styles.dim(t("watch.historyMore"))]),
  ].join("\n");
}

function diffText(context: CommandContext, target: ServiceRef, document: WatchDiff, limit: number): string {
  const { t, styles } = context;
  const { from, to } = document;
  if (to === null) {
    return t("watch.diffNone", { target: label(target) });
  }
  const source = sourceText(context, to.source);
  const lines = [
    from === null
      ? t("watch.diffFirst", { target: label(target), source, to: formatTime(to.at) })
      : t("watch.diffHeading", {
          target: label(target),
          source,
          from: formatTime(from.at),
          to: formatTime(to.at),
        }),
    t("watch.diffCounts", {
      new: document.new.length,
      fixed: document.fixed.length,
      unchanged: document.unchanged,
    }),
    ...(to.partial ? [styles.dim(t("watch.diffPartial"))] : []),
  ];
  if (from !== null && document.new.length === 0 && document.fixed.length === 0) {
    return [...lines, t("watch.diffSame")].join("\n");
  }
  const sections: Array<[MessageKey, WatchFinding[]]> = [
    ["watch.newHeading", document.new],
    ["watch.fixedHeading", document.fixed],
  ];
  for (const [heading, findings] of sections) {
    if (findings.length > 0) {
      lines.push("", t(heading), ...findingsTable(context, findings, limit));
    }
  }
  return lines.join("\n");
}

function exceptionsTable(
  context: CommandContext,
  exceptions: readonly WatchException[],
  withService: boolean,
): string {
  const { t } = context;
  return renderTable(
    [
      t("col.id"),
      ...(withService ? [t("col.service")] : []),
      t("col.advisory"),
      t("col.package"),
      t("col.kind"),
      t("col.until"),
      t("col.state"),
      t("col.by"),
      t("col.reason"),
    ],
    exceptions.map((exception) => [
      exception.id,
      ...(withService ? [`${exception.projectName}/${exception.serviceName}`] : []),
      exception.advisory,
      exception.packageName,
      t(`watch.kind.${exception.kind}`),
      dayOf(exception.endsAt),
      t(exceptionState(exception)),
      exception.author ?? "-",
      shortened(exception.reason.replace(/\s+/g, " "), MAX_REASON_CHARS),
    ]),
  );
}

const surveyText = ({ t }: CommandContext, survey: WatchSurvey): string =>
  t(foundNothingToRead(survey) ? "watch.status.nothing" : `watch.status.${survey.status}`);

const placeOf = ({ serviceName, node }: Pick<WatchedService, "serviceName" | "node">): string =>
  node === null ? serviceName : `${serviceName} (${node})`;

/** Servers that did not answer: what they found is missing, which the figures alone don't show. */
function warnSilent(context: CommandContext, silent: SilentServers | undefined): void {
  if (silent !== undefined && silent.count > 0) {
    context.warn(context.t("security.silent", { servers: silent.names.join(", ") }));
  }
}

/**
 * The services nobody knows the vulnerabilities of, among those that can be looked at: for want of a look, or
 * of an answer from their server.
 */
export function warnUnread(
  context: Pick<CommandContext, "t" | "warn">,
  services: readonly WatchedService[],
): void {
  const unread = readingsOf({ services: [...services] })?.unread ?? [];
  const isUnheard = ({ state }: WatchedService) => state === "unknown";
  for (const [key, which] of [
    ["security.unread", unread.filter((service) => !isUnheard(service))],
    ["security.unheard", unread.filter(isUnheard)],
  ] as const) {
    if (which.length > 0) {
      context.warn(context.t(key, { services: which.map(placeOf).join(", ") }));
    }
  }
}

function lastSurveyText(context: CommandContext, project: ProjectWatch): string {
  const survey = project.lastSurvey;
  if (survey === null) {
    return context.t("security.never.one");
  }
  return context.t("security.lastSurvey", {
    status: surveyText(context, survey),
    date: formatTime(survey.finishedAt ?? survey.startedAt),
  });
}

function readText(project: ProjectWatch): string {
  const readings = readingsOf(project);
  return readings === null || readings.readable === 0 ? "-" : `${readings.read}/${readings.readable}`;
}

function overviewText(context: CommandContext, document: SecurityOverview): string {
  const { t, styles } = context;
  const { settings, open, running, heldBack, projects } = document;
  const lines = [
    settings.enabled
      ? t("security.settings", {
          start: hourOf(settings.windowStart),
          end: hourOf(settings.windowEnd),
          severity: t(`severity.${settings.alertSeverity}`),
          days: settings.retentionDays,
        })
      : t("security.off"),
    t("security.open", {
      total: open.total,
      ...open.counts,
      week: open.newThisWeek,
      excepted: open.excepted,
    }),
    ...(open.oldestSince === null ? [] : [t("security.oldest", { date: dayOf(open.oldestSince) })]),
    ...(running === null
      ? []
      : [t("security.running", { project: running.projectName, date: formatTime(running.startedAt) })]),
    ...(running?.reason ? [t("security.heldBack", { reason: running.reason })] : []),
    ...(heldBack === null ? [] : [t("security.heldBack", { reason: heldBack })]),
  ];
  if (projects.length === 0) {
    return [...lines, "", t("security.noProjects")].join("\n");
  }
  const never = projects
    .filter((project) => project.surveyedAt === null)
    .map((project) => project.projectName);
  return [
    ...lines,
    "",
    renderTable(
      [
        t("col.project"),
        t("col.read"),
        t("col.open"),
        t("col.critical"),
        t("col.high"),
        t("col.newThisWeek"),
        t("col.oldest"),
        t("col.lastSurvey"),
        t("col.next"),
        t("col.note"),
      ],
      projects.map((project) => [
        project.projectName,
        readText(project),
        String(project.open.total),
        String(project.open.counts.critical),
        String(project.open.counts.high),
        String(project.open.newThisWeek),
        dayOf(project.open.oldestSince),
        lastSurveyText(context, project),
        formatTime(project.nextAt),
        project.ephemeral ? t("security.ephemeral") : project.watched ? "" : t("security.notWatched"),
      ]),
    ),
    ...(never.length === 0 ? [] : ["", styles.dim(t("security.never", { projects: never.join(", ") }))]),
  ].join("\n");
}

function projectText(context: CommandContext, project: ProjectWatch): string {
  const { t } = context;
  const survey = project.lastSurvey;
  return t("security.project", {
    project: project.projectName,
    status: survey === null ? "-" : surveyText(context, survey),
    total: project.open.total,
    critical: project.open.counts.critical,
    high: project.open.counts.high,
    new: survey?.new ?? 0,
    fixed: survey?.fixed ?? 0,
  });
}

function severityFrom(context: CommandContext): VulnerabilitySeverity | undefined {
  const value = textFlag(context, "severity");
  if (value !== undefined && !(VULNERABILITY_SEVERITIES as readonly string[]).includes(value)) {
    throw usage(context.t("usage.severity", { value, severities: VULNERABILITY_SEVERITIES.join(", ") }));
  }
  return value as VulnerabilitySeverity | undefined;
}

function projectFindingsText(
  context: CommandContext,
  document: ProjectVulnerabilities,
  limit: number,
): string {
  const { t, styles } = context;
  const { projectName: project, findings, omitted } = document;
  if (findings.length === 0) {
    return t("security.listNone", { project });
  }
  const shown = findings.slice(0, limit);
  const rest = findings.length - shown.length + omitted;
  return [
    t("security.listHeading", { project, count: findings.length + omitted }),
    renderTable(
      [
        t("col.severity"),
        t("col.advisory"),
        t("col.service"),
        t("col.package"),
        t("col.installed"),
        t("col.fixedIn"),
        t("col.note"),
      ],
      shown.map((finding) => [
        t(`severity.${finding.severity}`),
        finding.advisory,
        placeOf(finding),
        finding.packageName,
        finding.installedVersion === "" ? "-" : finding.installedVersion,
        finding.fixedVersion ?? "-",
        finding.exception === null ? "" : t("watch.excepted"),
      ]),
    ),
    ...(rest > 0 ? [styles.dim(t("scan.more", { count: rest, limit: findings.length }))] : []),
  ].join("\n");
}

/** The forms `opsifier scan` takes for the watch, beside the scan itself. */
export const WATCH_SCAN_FORMS: Readonly<Record<string, Form>> = {
  history: {
    flags: ["source", "limit"],
    async run(context, next) {
      const source = sourceFrom(context);
      const limit = limitFrom(context);
      const target = await onlyService(context, next);
      const document = await context.api.watch.history(target, { source, limit });
      return { data: document, text: () => historyText(context, target, document) };
    },
  },
  diff: {
    flags: ["source", "from", "to", "limit"],
    async run(context, next) {
      const source = sourceFrom(context);
      const limit = limitFrom(context);
      const target = await onlyService(context, next);
      const document = await context.api.watch.diff(target, {
        source,
        from: textFlag(context, "from"),
        to: textFlag(context, "to"),
      });
      return { data: document, text: () => diffText(context, target, document, limit ?? SHOWN_ROWS) };
    },
  },
  accept: {
    flags: ["reason", "until", "false-positive", "package", "installed", "location"],
    async run(context, next) {
      const { t } = context;
      const reason = textFlag(context, "reason");
      const until = textFlag(context, "until");
      if (reason === undefined || until === undefined) {
        throw usage(t("usage.watchAccept"));
      }
      const { target, value: advisory } = await serviceBefore(context, next, "advisory");
      const document = await context.api.watch.accept(target, {
        advisory,
        kind: context.flags["false-positive"] === true ? "false_positive" : "accepted_risk",
        reason,
        endsAt: until,
        packageName: textFlag(context, "package"),
        installedVersion: textFlag(context, "installed"),
        location: textFlag(context, "location"),
      });
      return {
        data: document,
        text: () =>
          [
            t("watch.accepted", {
              target: label(target),
              date: dayOf(document.items[0]?.endsAt ?? null),
              count: document.items.length,
            }),
            exceptionsTable(context, document.items, false),
            context.styles.dim(t("watch.acceptedNote")),
          ].join("\n"),
      };
    },
  },
  exceptions: {
    async run(context, next) {
      const target = await onlyService(context, next);
      const document = await context.api.watch.exceptions(target);
      return {
        data: document,
        text: () =>
          document.items.length === 0
            ? context.t("watch.exceptionsNone", { target: label(target) })
            : [
                context.t("watch.exceptionsHeading", { target: label(target), count: document.items.length }),
                exceptionsTable(context, document.items, false),
              ].join("\n"),
      };
    },
  },
  "exceptions end": {
    async run(context, next) {
      const { target, value: id } = await serviceBefore(context, next, "exception");
      const ended = await context.api.watch.endException(target, id);
      return {
        data: ended,
        text: () => context.t("watch.ended", { advisory: ended.advisory, target: label(target) }),
      };
    },
  },
};

/** The options of those forms, for `opsifier scan`. */
export const WATCH_SCAN_OPTIONS = {
  source: { type: "string", description: "flag.watchSource" },
  from: { type: "string", description: "flag.watchFrom" },
  to: { type: "string", description: "flag.watchTo" },
  reason: { type: "string", description: "flag.watchReason" },
  until: { type: "string", description: "flag.watchUntil" },
  "false-positive": { type: "boolean", description: "flag.watchFalsePositive" },
  package: { type: "string", description: "flag.watchPackage" },
  installed: { type: "string", description: "flag.watchInstalled" },
  location: { type: "string", description: "flag.watchLocation" },
} as const satisfies Command["options"];

export const WATCH_SCAN_USAGE = [
  "scan history [<project>/<service>] [--source image|dependencies] [--limit 30]",
  "scan diff [<project>/<service>] [--source image|dependencies] [--from <id>] [--to <id>]",
  "scan accept [<project>/<service>] <advisory> --reason <why> --until <day> [--false-positive] [--package <name>] [--installed <version>] [--location <place>]",
  "scan exceptions [<project>/<service>]",
  "scan exceptions end [<project>/<service>] <id>",
];

const SECURITY_FORMS: Readonly<Record<string, Form>> = {
  "": {
    async run(context) {
      const document = await context.api.watch.overview();
      if (document.silent === undefined) {
        // A panel of an earlier version, which looks at its own services only, and does not say so.
        const { projects } = await context.api.projects();
        warnLeftOut(
          context,
          projects.flatMap(({ services }) => services),
        );
      }
      warnSilent(context, document.silent);
      const unwatched = (document.nodes ?? []).filter(({ watched }) => !watched).map(({ name }) => name);
      if (unwatched.length > 0) {
        context.warn(context.t("security.nodesOff", { servers: unwatched.join(", ") }));
      }
      return { data: document, text: () => overviewText(context, document) };
    },
  },
  list: {
    flags: ["severity", "limit"],
    async run(context, next) {
      const severity = severityFrom(context);
      const limit = textFlag(context, "limit");
      const shown = limit === undefined ? SHOWN_ROWS : positiveInteger(context, limit);
      const project = oneArgument(context, next, "project");
      const document = await context.api.watch.vulnerabilities(project, { severity });
      warnUnread(context, document.services);
      return { data: document, text: () => projectFindingsText(context, document, shown) };
    },
  },
  survey: {
    flags: ["detach"],
    async run(context, next) {
      const project = oneArgument(context, next, "project");
      const { action } = await context.api.watch.survey(project);
      if (context.flags.detach === true) {
        return queued(context, action, "work.queued", project, {
          work: workText(context.t, action.title, project),
        });
      }
      await waitForAction(context, action, project);
      const watch = await context.api.watch.project(project);
      if (watch.services === undefined) {
        warnLeftOut(context, (await context.api.project(project)).services);
      } else {
        warnUnread(context, watch.services);
      }
      return { data: watch, text: () => projectText(context, watch) };
    },
  },
  exceptions: {
    flags: ["all"],
    async run(context) {
      const all = context.flags.all === true;
      const document = await context.api.watch.allExceptions(all ? "all" : "active");
      warnSilent(context, document.silent);
      const { t } = context;
      return {
        data: document,
        text: () =>
          document.items.length === 0
            ? t("security.exceptionsNone")
            : [
                t(all ? "security.exceptionsAllHeading" : "security.exceptionsHeading", {
                  count: document.items.length,
                }),
                exceptionsTable(context, document.items, true),
              ].join("\n"),
      };
    },
  },
};

export const SECURITY_COMMAND: Command = {
  name: "security",
  group: "everyday",
  verbs: ["list", "survey", "exceptions"],
  args: "",
  more: [
    "security list <project> [--severity high] [--limit 20]",
    "security survey <project> [--detach]",
    "security exceptions [--all]",
  ],
  options: {
    severity: { type: "string", description: "flag.severity" },
    limit: { type: "string", description: "flag.limit" },
    all: { type: "boolean", description: "flag.watchAll" },
    ...detachOption,
  },
  run: (context) => runForm(context, "security", SECURITY_FORMS),
};
