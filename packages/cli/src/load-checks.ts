import type { ServiceRef } from "@opsifier/client";
import {
  defaultLoadCheck,
  type LoadCheck,
  type LoadFailure,
  type LoadStep,
  type ServiceLoadChecks,
} from "@opsifier/contract";
import { formatTime, renderTable, sizeText } from "./format";
import type { MessageKey } from "./messages";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  confirmValue,
  type Form,
  label,
  onlyService,
  orMissing,
  positiveInteger,
  queued,
  textFlag,
  usage,
} from "./shared";
import { endedAction, followAction } from "./wait";

/** How fast an app gives its pages to many visitors at once, and what they see when a copy of it ends. */

const duration = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const orNone = <Value>(value: Value | null, text: (value: Value) => string): string =>
  value === null ? "-" : text(value);

const copiesText = ({ t }: CommandContext, count: number): string =>
  count === 1 ? t("load.copy") : t("load.copies", { count });

const failuresText = ({ t }: CommandContext, failures: readonly LoadFailure[]): string =>
  failures
    .map(({ what, count }) =>
      t("load.failure", { what: what === "timeout" || what === "cut" ? t(`load.${what}`) : what, count }),
    )
    .join(", ");

const SAID_REASONS = ["memory_limit", "server_memory", "unhealthy"] as const;
type SaidReason = (typeof SAID_REASONS)[number];

function endedText(context: CommandContext, target: ServiceRef, step: LoadStep): string {
  const { t } = context;
  const isSaid = (SAID_REASONS as readonly (string | null)[]).includes(step.endReason);
  return t("load.ended", {
    copies: copiesText(context, step.copies),
    ended: copiesText(context, step.ended),
    reason: t(`load.reason.${isSaid ? (step.endReason as SaidReason) : "other"}`, { target: label(target) }),
  });
}

function stepsText(context: CommandContext, { steps }: LoadCheck): string {
  const { t } = context;
  return renderTable(
    [
      t("col.copies"),
      t("col.perSecond"),
      t("col.half"),
      t("col.most"),
      t("col.nearlyAll"),
      t("col.failed"),
      t("col.memory"),
      t("col.cores"),
    ],
    steps.map((step) => [
      String(step.copies),
      step.perSecond.toFixed(1),
      orNone(step.p50Ms, duration),
      orNone(step.p95Ms, duration),
      orNone(step.p99Ms, duration),
      String(step.failed),
      orNone(step.memoryBytes, sizeText),
      orNone(step.cores, (cores) => cores.toFixed(2)),
    ]),
  );
}

function stopsText({ t }: CommandContext, { stops }: LoadCheck): string {
  return renderTable(
    [t("col.copies"), t("col.failed"), t("col.away"), t("col.back")],
    stops.map(({ copies, failed, awayMs, backMs }) => [
      String(copies),
      String(failed),
      awayMs === 0 ? t("load.never") : duration(awayMs),
      backMs === null ? t("load.notBack") : duration(backMs),
    ]),
  );
}

/** Each page, with how long it took for each number of copies. */
const pagesText = ({ t }: CommandContext, { paths, steps }: LoadCheck): string =>
  renderTable(
    [t("col.page"), ...steps.map(({ copies }) => String(copies))],
    paths.map((path) => [
      path,
      ...steps.map(({ pages }) => orNone(pages.find((page) => page.path === path)?.p95Ms ?? null, duration)),
    ]),
  );

function checkText(context: CommandContext, target: ServiceRef, check: LoadCheck): string {
  const { t } = context;
  const { steps, stops } = check;
  return [
    t("load.headline", {
      target: label(target),
      time: formatTime(check.startedAt),
      visitors: check.visitors,
      seconds: check.seconds,
    }),
    ...(check.status === "failed" ? [t("load.failed", { id: check.id })] : []),
    ...(check.status === "running" ? [t("load.running")] : []),
    ...(check.simulated ? [t("load.simulated")] : []),
    ...(check.uncached ? [t("load.uncached")] : []),
    "",
    ...(steps.length === 0 ? [t("load.nothing")] : [stepsText(context, check)]),
    ...[...steps, ...stops]
      .filter(({ failed }) => failed > 0)
      .map(({ copies, failures }) =>
        t("load.failures", {
          copies: copiesText(context, copies),
          failures: failuresText(context, failures),
        }),
      ),
    ...steps.filter(({ ended }) => ended > 0).map((step) => endedText(context, target, step)),
    ...(stops.length === 0 ? [] : ["", t("load.stops"), stopsText(context, check)]),
    ...(steps.length === 0 || check.paths.length < 2 ? [] : ["", t("load.pages"), pagesText(context, check)]),
    ...(check.notes.length === 0 ? [] : ["", ...check.notes.map((note) => t(`load.note.${note}`))]),
  ].join("\n");
}

/** `--copies 1,2,2,1`. */
function copiesFrom(context: CommandContext): number[] | undefined {
  const value = textFlag(context, "copies");
  if (value === undefined) {
    return undefined;
  }
  const copies = value.split(",").map(Number);
  if (copies.some((count) => !Number.isInteger(count) || count < 1)) {
    throw usage(context.t("usage.loadCopies", { value }));
  }
  return copies;
}

const numberFrom = (context: CommandContext, name: string): number | undefined => {
  const value = textFlag(context, name);
  return value === undefined ? undefined : positiveInteger(context, value);
};

async function load(
  context: CommandContext,
  target: ServiceRef,
  paths: string[] | undefined,
): Promise<CommandResult> {
  const { t, flags, api } = context;
  const visitors = numberFrom(context, "visitors") ?? defaultLoadCheck.visitors;
  const seconds = numberFrom(context, "seconds") ?? defaultLoadCheck.seconds;
  const copies = copiesFrom(context) ?? defaultLoadCheck.copies;
  const stop = flags["no-stop"] !== true;
  const name = label(target);
  const confirm = confirmValue(
    context,
    [
      t("confirm.load", {
        target: name,
        copies: copies.map((count) => copiesText(context, count)).join(", "),
        visitors,
        seconds,
      }),
      ...(stop ? [t("confirm.loadStop")] : []),
      t("confirm.loadHow", { service: target.service }),
    ].join(" "),
  );
  const action = await api.tests.measure(target, {
    ...(paths === undefined ? {} : { paths }),
    visitors,
    seconds,
    copies,
    uncached: flags.uncached === true,
    stop,
    confirm,
  });
  if (flags.detach === true) {
    return queued(context, action, "load.queued", name);
  }
  const ended = await followAction(context, action, name);
  const check = await orMissing(api.tests.load(target, action.id));
  return ended.status === "succeeded" && check !== undefined
    ? { data: check, text: () => checkText(context, target, check) }
    : endedAction(context, ended, name);
}

function listText(context: CommandContext, target: ServiceRef, { checks }: ServiceLoadChecks): string {
  const { t, styles } = context;
  const [latest] = checks;
  if (latest === undefined) {
    return t("load.none", { target: label(target) });
  }
  return [
    checkText(context, target, latest),
    ...(checks.length === 1
      ? []
      : [
          "",
          renderTable(
            [t("col.measured"), t("col.asked"), t("col.copies"), t("col.perSecond"), t("col.most"), "ID"],
            checks.map((check) => [
              formatTime(check.startedAt),
              `${check.visitors} x ${check.seconds} s`,
              check.steps.map(({ copies }) => copies).join(", ") || "-",
              check.steps.map(({ perSecond }) => perSecond.toFixed(1)).join(", ") || "-",
              check.steps.map(({ p95Ms }) => orNone(p95Ms, duration)).join(", ") || "-",
              check.id,
            ]),
          ),
          styles.dim(t("load.next", { target: label(target) })),
        ]),
  ].join("\n");
}

/** The measures that are kept, or the one that `--run` names. */
async function loads(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const { t, api } = context;
  const id = textFlag(context, "run");
  if (id !== undefined) {
    const check = await api.tests.load(target, id);
    return { data: check, text: () => checkText(context, target, check) };
  }
  const document = await api.tests.loads(target);
  const { unavailable, checks } = document;
  const reason: MessageKey | null = unavailable === null ? null : `load.${unavailable}`;
  return {
    data: document,
    text: () =>
      reason !== null && checks.length === 0
        ? t(reason, { target: label(target), project: target.project })
        : listText(context, target, document),
  };
}

export const loadForms = (
  pathsFrom: (context: CommandContext) => string[] | undefined,
): Readonly<Record<string, Form>> => ({
  load: {
    flags: ["path", "visitors", "seconds", "copies", "uncached", "no-stop", "confirm", "detach"],
    run: async (context, next) => load(context, await onlyService(context, next), pathsFrom(context)),
  },
  loads: {
    flags: ["run"],
    run: async (context, next) => loads(context, await onlyService(context, next)),
  },
});

export const LOAD_USAGE = [
  "tests load [<project>/<service>] [--path /,/contact] [--visitors 10] [--seconds 20] [--copies 1,2] [--uncached] [--no-stop] --confirm <service> [--detach]",
  "tests loads [<project>/<service>] [--run <id>]",
];

export const LOAD_OPTIONS = {
  visitors: { type: "string", description: "flag.loadVisitors" },
  seconds: { type: "string", description: "flag.loadSeconds" },
  copies: { type: "string", description: "flag.loadCopies" },
  uncached: { type: "boolean", description: "flag.loadUncached" },
  "no-stop": { type: "boolean", description: "flag.loadNoStop" },
  confirm: { type: "string", description: "flag.loadConfirm" },
} as const satisfies Command["options"];
