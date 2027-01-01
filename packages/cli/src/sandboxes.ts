import { ClientError } from "@opsifier/client";
import type { Sandbox, SandboxList } from "@opsifier/contract";
import { formatTime, renderFields, renderTable } from "./format";
import { requestKeyOf, requestOptions } from "./requests";
import {
  argument,
  type Command,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  oneArgument,
  onlyFlags,
  positiveInteger,
  requireYes,
  textFlag,
  verbOf,
  waitOption,
  yesOption,
} from "./shared";
import { pollUntil } from "./wait";

/**
 * Copies of a project made for a program to try something in, each on a closed network and gone at its time. What
 * may be copied, and whether any is made at all, is set in the panel's pages by an administrator, and by nothing else.
 */

const WAITING = { detached: "sandbox.detached", gaveUp: "sandbox.gaveUp" } as const;

/** By its id, or by the name of the project it is, which is what every other command calls it. */
async function idOf({ api }: CommandContext, named: string): Promise<string> {
  const { sandboxes } = await api.sandboxes.list();
  // The newest comes first: a name can serve again once the sandbox that had it is gone.
  return sandboxes.find(({ id, project }) => id === named || project === named)?.id ?? named;
}

function listText({ t }: CommandContext, { rules, held, models, sandboxes }: SandboxList): string {
  const { on, limit, defaultHours, maxHours } = rules;
  return [
    on ? t("sandbox.panelIsOn", { limit, defaultHours, maxHours, held }) : t("sandbox.panelIsOff"),
    models.length === 0
      ? t("empty.sandboxModels")
      : t("sandbox.models", {
          models: models
            .map(({ project, problem }) =>
              problem === null ? project : `${project} (${t(`sandbox.problem.${problem}`)})`,
            )
            .join(", "),
        }),
    "",
    sandboxes.length === 0
      ? t("empty.sandboxes")
      : renderTable(
          [t("col.project"), t("col.copyOf"), t("col.state"), t("col.askedBy"), t("col.goes")],
          sandboxes.map(({ project, model, state, madeBy, expiresAt, endedAt }) => [
            project,
            model,
            t(`sandbox.state.${state}`),
            madeBy,
            formatTime(endedAt ?? expiresAt),
          ]),
        ),
  ].join("\n");
}

function oneText({ t, styles }: CommandContext, sandbox: Sandbox): string {
  const { id, project, model, state, error, madeBy, expiresAt, endedAt, services } = sandbox;
  return [
    renderFields([
      [t("field.project"), project],
      [t("sandbox.copyOf"), model],
      [t("sandbox.stands"), t(`sandbox.state.${state}`)],
      ...(error === null ? [] : [[t("sandbox.why"), error] as const]),
      [t("sandbox.askedBy"), madeBy],
      [t(endedAt === null ? "sandbox.goes" : "sandbox.went"), formatTime(endedAt ?? expiresAt)],
      [t("sandbox.id"), id],
    ]),
    ...(services.length === 0
      ? []
      : [
          "",
          renderTable(
            [t("col.service"), t("col.type"), t("col.status")],
            services.map(({ name, type, status }) => [name, type, status]),
          ),
        ]),
    ...(state === "ready" ? ["", styles.dim(t("sandbox.next", { project }))] : []),
  ].join("\n");
}

const shown = (context: CommandContext, sandbox: Sandbox): CommandResult => ({
  data: sandbox,
  text: () => oneText(context, sandbox),
});

/** Asks after one until `finished` says so. The panel goes on with it, whether or not anybody waits. */
const follow = (context: CommandContext, { id, project }: Sandbox, finished: (sandbox: Sandbox) => boolean) =>
  pollUntil(
    context,
    project,
    (signal) => context.api.sandboxes.read(id, signal),
    finished,
    () => undefined,
    WAITING,
  );

async function start(context: CommandContext, from: number): Promise<CommandResult> {
  const { api, t, flags, mode, styles } = context;
  onlyFlags(context, "sandbox start", ["hours", "request-key", "wait"]);
  const model = oneArgument(context, from, "<project>");
  const hours = textFlag(context, "hours");
  const asked = await api.sandboxes.make({
    model,
    ...(hours === undefined ? {} : { hours: positiveInteger(context, hours) }),
    ...requestKeyOf(context),
  });
  const { project } = asked;
  if (flags.wait !== true) {
    return {
      data: asked,
      text: () =>
        asked.state === "making"
          ? [
              t("sandbox.asked", { project, model, date: formatTime(asked.expiresAt) }),
              styles.dim(t("sandbox.look", { project })),
            ].join("\n")
          : oneText(context, asked),
    };
  }
  if (mode === "text") {
    context.print(styles.dim(t("sandbox.following", { project })));
  }
  const made = await follow(context, asked, ({ state }) => state !== "making");
  const result = shown(context, made);
  if (made.state === "ready") {
    return result;
  }
  context.print(mode === "json" ? JSON.stringify(made, null, 2) : `\n${result.text()}`);
  throw new ClientError(
    "sandbox_not_made",
    made.error === null
      ? t("sandbox.removedFirst", { project })
      : t("sandbox.failed", { project, reason: made.error }),
  );
}

async function end(context: CommandContext, from: number): Promise<CommandResult> {
  const { api, t, flags, styles } = context;
  onlyFlags(context, "sandbox end", ["yes", "wait"]);
  const named = oneArgument(context, from, "<sandbox>");
  requireYes(context, t("confirm.sandboxEnd", { sandbox: named }));
  const ending = await api.sandboxes.end(await idOf(context, named));
  const { project } = ending;
  if (flags.wait === true) {
    // One that could not be made went by itself, and stays listed as such.
    const gone = await follow(context, ending, ({ endedAt }) => endedAt !== null);
    return { data: gone, text: () => t("sandbox.gone", { project }) };
  }
  return {
    data: ending,
    text: () =>
      ending.endedAt === null
        ? [t("sandbox.ending", { project }), styles.dim(t("sandbox.look", { project }))].join("\n")
        : t("sandbox.gone", { project }),
  };
}

export const SANDBOX_COMMANDS: readonly Command[] = [
  {
    name: "sandboxes",
    group: "other",
    args: "",
    async run(context) {
      noMoreArguments(context, 0);
      const list = await context.api.sandboxes.list();
      return { data: list, text: () => listText(context, list) };
    },
  },
  {
    name: "sandbox",
    group: "other",
    verbs: ["start", "end"],
    args: "<sandbox>",
    more: [
      "sandbox start <project> [--hours 4] [--request-key <key>] [--wait]",
      "sandbox end <sandbox> --yes [--wait]",
    ],
    options: {
      hours: { type: "string", description: "flag.sandboxHours" },
      "request-key": requestOptions["request-key"],
      ...yesOption,
      ...waitOption,
    },
    async run(context) {
      const { verb, from } = verbOf(context, ["start", "end"]);
      if (verb !== undefined) {
        return (verb === "start" ? start : end)(context, from);
      }
      onlyFlags(context, "sandbox <sandbox>", []);
      const named = argument(context, 0, "<sandbox>");
      noMoreArguments(context, 1);
      return shown(context, await context.api.sandboxes.read(await idOf(context, named)));
    },
  },
];
