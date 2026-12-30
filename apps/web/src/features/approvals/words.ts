import { type Approval, type ApprovalCall, type ApprovalWhat, exemptionRisk } from "@opsifier/contract";
import type { TFunction } from "i18next";
import { ApiError } from "../../lib/api";
import { errorMessage } from "../../lib/forms";
import type { VisualState } from "../../ui";

/** How many addresses a range lets in: few people can tell from the way it is written. */
function sizeOf(t: TFunction, value: string): string | null {
  const [address = "", prefix] = value.split("/");
  if (prefix === undefined) {
    return null;
  }
  return address.includes(":")
    ? t("approvals:wideRange")
    : t("approvals:range", { count: 2 ** (32 - Number(prefix)) });
}

const EXEMPTIONS = { exemption_path: "path", exemption_ip: "ip", exemption_method: "method" } as const;

/** Said apart from the rest: how a site would be open to anybody, or could be. */
function warningsOf(
  t: TFunction,
  { action, values }: ApprovalWhat,
  params: Record<string, string | null>,
): string[] {
  const kind = (EXEMPTIONS as Partial<Record<string, "path" | "ip" | "method">>)[action];
  const risk =
    kind === undefined ? null : exemptionRisk({ kind, value: values.value ?? "", path: values.path });
  return [
    ...(values.open === "yes" ? [t("approvals:opens", params)] : []),
    ...(risk === null ? [] : [t(`server-purpose:allowlist.risks.${risk}`)]),
  ];
}

/** The words of one change: what it is, and what comes of it for the visitors. */
export function wordsOf(t: TFunction, what: ApprovalWhat) {
  const { action, server, project, service, values } = what;
  const params = {
    ...values,
    project,
    service,
    server: server ?? t("approvals:panelServer"),
  };
  const effect = t(`approvals:effect.${action}`, params);
  const size = action === "exemption_ip" ? sizeOf(t, values.value ?? "") : null;
  return {
    title: t(`approvals:what.${action}`, params),
    effect: size === null ? effect : `${size} ${effect}`,
    warnings: warningsOf(t, what, params),
  };
}

interface Change {
  key: string;
  title: string;
  call: ApprovalCall;
}

export interface ChangeGroup {
  key: string;
  effect: string;
  warnings: string[];
  places: Array<{ key: string; addresses: readonly string[]; changes: Change[] }>;
}

/** Says once what holds for several changes in a row: what comes of them, and the addresses they are about. */
export function groupsOf(t: TFunction, calls: readonly ApprovalCall[]): ChangeGroup[] {
  const groups: ChangeGroup[] = [];
  for (const [index, call] of calls.entries()) {
    const key = String(index);
    const { title, effect, warnings } = wordsOf(t, call.what);
    const { addresses } = call.what;
    let group = groups.at(-1);
    if (group === undefined || group.effect !== effect || group.warnings.join() !== warnings.join()) {
      group = { key, effect, warnings, places: [] };
      groups.push(group);
    }
    let place = group.places.at(-1);
    if (place === undefined || place.addresses.join() !== addresses.join()) {
      place = { key, addresses, changes: [] };
      group.places.push(place);
    }
    place.changes.push({ key, title, call });
  }
  return groups;
}

const isFailure = (status: number): boolean => status < 200 || status >= 400;

/** Why a call that was approved did not go through. Null when it did, or was never made. */
export function failureOf(t: TFunction, { outcome }: ApprovalCall): string | null {
  if (outcome === null || !isFailure(outcome.status)) {
    return null;
  }
  const { error } = (outcome.answer ?? {}) as {
    error?: { code?: string; message?: string; params?: Record<string, string | number> };
  };
  return errorMessage(
    new ApiError(
      outcome.status,
      error?.code ?? "",
      error?.message ?? t("approvals:noAnswer"),
      {},
      error?.params,
    ),
    t,
  );
}

const STATES: Record<Approval["status"], VisualState> = {
  waiting: "progress",
  running: "progress",
  done: "running",
  failed: "failed",
  refused: "stopped",
  withdrawn: "stopped",
  expired: "stopped",
};

export const stateOfApproval = ({ status }: Approval): VisualState => STATES[status];

/** Who asks: the key when there is one, since that is what a person can take back. */
export const askerOf = (t: TFunction, { apiKey, askedBy }: Approval): string =>
  apiKey === null ? askedBy : t("approvals:key", { key: apiKey });
