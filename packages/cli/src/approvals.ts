import { ClientError } from "@opsifier/client";
import {
  APPROVAL_HOURS,
  type Approval,
  type ApprovalList,
  type AskApprovalRequest,
  MAX_APPROVAL_CALLS,
} from "@opsifier/contract";
import { formatTime, renderTable } from "./format";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  type OptionSpec,
  oneArgument,
  onlyFlags,
  textFlag,
  usage,
  verbOf,
} from "./shared";
import { pollUntil } from "./wait";

/**
 * What a key can't do, asked of a person: the panel shows them the exact calls in plain words, and makes
 * them once somebody approves. Nothing here ever answers in their place.
 */

export type AskedCall = AskApprovalRequest["calls"][number];

export const askOptions: Record<string, OptionSpec> = {
  reason: { type: "string", description: "flag.askReason" },
  detach: { type: "boolean", short: "d", description: "flag.detachApproval" },
};

const isAnswered = ({ status }: Approval): boolean => status !== "waiting" && status !== "running";

const hasFailed = (outcome: Approval["calls"][number]["outcome"]): boolean =>
  outcome !== null && (outcome.status < 200 || outcome.status >= 400);

/** The end of a request that was not approved, or that failed as its call would have for anybody. */
function endOf({ t }: CommandContext, approval: Approval): ClientError | undefined {
  const { id, status, calls, comment, answeredBy } = approval;
  if (status === "refused") {
    const by = answeredBy ?? "-";
    return new ClientError(
      "approval_refused",
      comment === null ? t("approvals.refused", { by }) : t("approvals.refusedWith", { by, comment }),
      403,
    );
  }
  if (status === "withdrawn" || status === "expired") {
    return new ClientError(`approval_${status}`, t(`approvals.${status}`), 403);
  }
  const failed = calls.find(({ outcome }) => hasFailed(outcome));
  if (status !== "failed" || failed === undefined) {
    return undefined;
  }
  const said = (failed.outcome?.answer as { error?: { code?: string; message?: string } } | null)?.error;
  const message = said?.message ?? t("approvals.noAnswer");
  const done = calls.filter(({ outcome }) => outcome !== null && !hasFailed(outcome)).length;
  return new ClientError(
    said?.code ?? "approval_failed",
    calls.length === 1
      ? message
      : t("approvals.failedAmong", { title: failed.what.title, message, done, total: calls.length, id }),
    // Nobody can tell how far a call got when the panel stopped in the middle of it.
    failed.outcome?.status || 500,
  );
}

/** Waits for somebody's answer, and ends as the call itself would have. */
async function answerTo(context: CommandContext, id: string): Promise<Approval> {
  const approval = await pollUntil(
    context,
    id,
    (signal) => context.api.approval(id, signal),
    isAnswered,
    () => undefined,
    { detached: "approvals.detached", gaveUp: "approvals.gaveUp" },
  );
  const end = endOf(context, approval);
  if (end !== undefined) {
    throw end;
  }
  return approval;
}

/** What somebody had to say of the same, for a program not to insist without knowing. */
function refusedBefore({ t }: CommandContext, { refusedBefore: refusal }: Approval): string[] {
  if (refusal === null) {
    return [];
  }
  const { by, at, comment } = refusal;
  const params = { by, at: formatTime(at) };
  return [
    comment === null ? t("approvals.before", params) : t("approvals.beforeWith", { ...params, comment }),
  ];
}

/** Asks for these calls, says where a person answers, and waits for it unless `--detach` says not to. */
export async function askPerson(context: CommandContext, calls: AskedCall[]): Promise<Approval> {
  const { t, api, styles, client } = context;
  const reason = textFlag(context, "reason")?.trim();
  if (reason === undefined || reason === "") {
    throw usage(t("usage.askReason"));
  }
  if (calls.length > MAX_APPROVAL_CALLS) {
    throw usage(t("usage.askCalls", { count: calls.length, limit: MAX_APPROVAL_CALLS }));
  }
  const asked = await api.askApproval({ reason, calls });
  context.warn(
    [
      t("approvals.open", { link: styles.link(new URL(asked.page, client.panelOrigin).toString()) }),
      ...asked.calls.map(({ what }) => `  - ${what.title}`),
      ...refusedBefore(context, asked),
      styles.dim(t("approvals.waits", { hours: APPROVAL_HOURS, id: asked.id })),
    ].join("\n"),
  );
  return context.flags.detach === true ? asked : answerTo(context, asked.id);
}

/** The panel says so with the refusal, whether it is the key or the command line that may not do this. */
const canBeAsked = (error: unknown): boolean =>
  error instanceof ClientError && error.params?.askable === "yes";

/**
 * Makes these calls when whoever is signed in may, and asks a person otherwise. They all take the same
 * right: a refusal of the first comes before anything was done.
 */
export async function doOrAsk(
  context: CommandContext,
  calls: AskedCall[],
): Promise<{ answers: unknown[]; approval: Approval | null }> {
  const [first, ...others] = calls;
  if (first === undefined) {
    return { answers: [], approval: null };
  }
  const make = ({ method, path, body }: AskedCall) => context.client.request(method, path, { body });
  const answers: unknown[] = [];
  try {
    answers.push(await make(first));
  } catch (error) {
    if (!canBeAsked(error)) {
      throw error;
    }
    const approval = await askPerson(context, calls);
    return { answers: approval.calls.flatMap(({ outcome }) => outcome?.answer ?? []), approval };
  }
  for (const call of others) {
    answers.push(await make(call));
  }
  return { answers, approval: null };
}

function listText({ t }: CommandContext, { approvals }: ApprovalList): string {
  return approvals.length === 0
    ? t("empty.approvals")
    : renderTable(
        [t("col.id"), t("col.state"), t("col.askedAt"), t("col.askedBy"), t("col.askedFor"), t("col.by")],
        approvals.map(({ id, status, askedAt, askedBy, apiKey, calls, answeredBy }) => [
          id,
          t(`approvals.status.${status}`),
          formatTime(askedAt),
          apiKey ?? askedBy,
          `${calls[0]?.what.title ?? "-"}${calls.length > 1 ? ` (+${calls.length - 1})` : ""}`,
          answeredBy ?? "-",
        ]),
      );
}

function oneText(context: CommandContext, approval: Approval): string {
  const { t, client } = context;
  const { status, calls, reason, askedBy, apiKey, askedAt, expiresAt, answeredBy, comment, page } = approval;
  return [
    `${t(`approvals.status.${status}`)}${answeredBy === null ? "" : ` (${answeredBy})`}`,
    ...calls.map(({ what, outcome }) => {
      const failure = (outcome?.answer as { error?: { message?: string } } | null)?.error?.message;
      return `  - ${what.title}${failure === undefined ? "" : `: ${failure}`}`;
    }),
    t("approvals.askedBy", { who: apiKey ?? askedBy, at: formatTime(askedAt) }),
    t("approvals.reason", { reason }),
    ...(comment === null ? [] : [t("approvals.comment", { comment })]),
    ...refusedBefore(context, approval),
    ...(status === "waiting"
      ? [
          t("approvals.answerAt", {
            link: new URL(page, client.panelOrigin).toString(),
            until: formatTime(expiresAt),
          }),
        ]
      : []),
  ].join("\n");
}

async function approvalsCommand(context: CommandContext): Promise<CommandResult> {
  const { api, t } = context;
  const { verb, from } = verbOf(context, ["wait", "withdraw"] as const);
  onlyFlags(context, `approvals${verb === undefined ? "" : ` ${verb}`}`, []);
  if (verb === "wait") {
    const approval = await answerTo(context, oneArgument(context, from, "<id>"));
    return { data: approval, text: () => oneText(context, approval) };
  }
  if (verb === "withdraw") {
    const approval = await api.withdrawApproval(oneArgument(context, from, "<id>"));
    return { data: approval, text: () => t("approvals.taken", { id: approval.id }) };
  }
  noMoreArguments(context, 1);
  const id = context.positionals[0];
  if (id !== undefined) {
    const approval = await api.approval(id);
    return { data: approval, text: () => oneText(context, approval) };
  }
  const list = await api.approvals();
  return { data: list, text: () => listText(context, list) };
}

export const APPROVALS_COMMAND: Command = {
  name: "approvals",
  group: "other",
  args: "[<id>]",
  verbs: ["wait", "withdraw"],
  more: ["approvals wait <id>", "approvals withdraw <id>"],
  run: approvalsCommand,
};
