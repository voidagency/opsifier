import { type ApprovalAction, type ApprovalCall, type ApprovalWhat, approvalActions } from "./approvals";
import { exemptionRisk } from "./server-purpose";

type Risk = NonNullable<ReturnType<typeof exemptionRisk>>;

/** What a person is told before they approve: one sentence each, which every app has in its languages. */
export type ApprovalSentence =
  | `what.${ApprovalAction}`
  | `effect.${ApprovalAction}`
  | `risks.${Risk}`
  | "opens"
  | "range"
  | "wideRange"
  | "panelServer";
export type SayApproval = (sentence: ApprovalSentence, vars: Record<string, string | number>) => string;

/** How many addresses a range lets in: few people can tell from the way it is written. */
function sizeOf(say: SayApproval, value: string): string | null {
  const [address = "", prefix] = value.split("/");
  if (prefix === undefined) {
    return null;
  }
  return address.includes(":") ? say("wideRange", {}) : say("range", { count: 2 ** (32 - Number(prefix)) });
}

const EXEMPTIONS = { exemption_path: "path", exemption_ip: "ip", exemption_method: "method" } as const;

/** Said apart from the rest: how a site would be open to anybody, or could be. */
function warningsOf(
  say: SayApproval,
  { action, values }: ApprovalWhat,
  vars: Record<string, string>,
): string[] {
  const kind = (EXEMPTIONS as Partial<Record<string, "path" | "ip" | "method">>)[action];
  const risk =
    kind === undefined ? null : exemptionRisk({ kind, value: values.value ?? "", path: values.path });
  return [
    ...(values.open === "yes" ? [say("opens", vars)] : []),
    ...(risk === null ? [] : [say(`risks.${risk}`, {})]),
  ];
}

export interface ApprovalWords {
  title: string;
  /** What comes of it for the visitors. Null for a change the app has no words for: the panel is newer than it is. */
  effect: string | null;
  warnings: string[];
  /** The node it happens on, when the title doesn't name it. */
  where: string | null;
}

/** The words of one change: what it is, and what comes of it for the visitors. */
export function approvalWords(say: SayApproval, what: ApprovalWhat): ApprovalWords {
  const { action, server, project, service, values } = what;
  if (!(approvalActions as readonly string[]).includes(action)) {
    return { title: what.title, effect: null, warnings: [], where: server };
  }
  const vars = {
    ...values,
    project: project ?? "",
    service: service ?? "",
    server: server ?? say("panelServer", {}),
  };
  const effect = say(`effect.${action}`, vars);
  const size = action === "exemption_ip" ? sizeOf(say, values.value ?? "") : null;
  return {
    title: say(`what.${action}`, vars),
    effect: size === null ? effect : `${size} ${effect}`,
    warnings: warningsOf(say, what, vars),
    where: action.startsWith("exemption_") ? server : null,
  };
}

interface Change {
  key: string;
  title: string;
  call: ApprovalCall;
}

export interface ApprovalGroup {
  key: string;
  effect: string | null;
  warnings: string[];
  places: Array<{ key: string; where: string | null; addresses: readonly string[]; changes: Change[] }>;
}

/** Says once what holds for several changes in a row: what comes of them, and the addresses they are about. */
export function approvalGroups(say: SayApproval, calls: readonly ApprovalCall[]): ApprovalGroup[] {
  const groups: ApprovalGroup[] = [];
  for (const [index, call] of calls.entries()) {
    const key = String(index);
    const { title, effect, warnings, where } = approvalWords(say, call.what);
    const { addresses } = call.what;
    let group = groups.at(-1);
    if (group === undefined || group.effect !== effect || group.warnings.join() !== warnings.join()) {
      group = { key, effect, warnings, places: [] };
      groups.push(group);
    }
    let place = group.places.at(-1);
    if (place === undefined || place.where !== where || place.addresses.join() !== addresses.join()) {
      place = { key, where, addresses, changes: [] };
      group.places.push(place);
    }
    place.changes.push({ key, title, call });
  }
  return groups;
}

export interface ApprovalFailure {
  status: number;
  code: string;
  /** In English, as the panel's API writes it. Null when it said nothing. */
  message: string | null;
  params?: Record<string, string | number>;
}

/** Why a call that was approved did not go through. Null when it did, or was never made. */
export function approvalFailure({ outcome }: ApprovalCall): ApprovalFailure | null {
  if (outcome === null || (outcome.status >= 200 && outcome.status < 400)) {
    return null;
  }
  const { error } = (outcome.answer ?? {}) as { error?: Partial<ApprovalFailure> };
  return {
    status: outcome.status,
    code: error?.code ?? "",
    message: error?.message ?? null,
    ...(error?.params === undefined ? {} : { params: error.params }),
  };
}
