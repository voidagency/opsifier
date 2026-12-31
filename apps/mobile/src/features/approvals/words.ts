import {
  type Approval,
  type ApprovalCall,
  type ApprovalStatus,
  approvalFailure,
  approvalGroups,
  approvalWords,
} from "@opsifier/contract";
import type { Translate } from "../../i18n/I18nProvider";
import { describeError } from "../../ui/describe-error";
import type { Tone } from "../../ui/theme";

const sayIn =
  (t: Translate): Parameters<typeof approvalWords>[0] =>
  (sentence, vars) =>
    t(`approvals.${sentence}`, vars);

export const groupsOf = (t: Translate, calls: readonly ApprovalCall[]) => approvalGroups(sayIn(t), calls);

/** Whether this app can say what would come of all of it. Nobody is to approve what they were not told. */
export const canBeRead = (t: Translate, { calls }: Approval): boolean =>
  groupsOf(t, calls).every(({ effect }) => effect !== null);

/** What it asks for, on one line: its first change, and how many come with it. */
export function titleOf(t: Translate, { calls }: Approval): string {
  const [first, ...others] = calls;
  if (first === undefined) {
    return "";
  }
  const { title } = approvalWords(sayIn(t), first.what);
  return others.length === 0 ? title : `${title} ${t("approvals.andOthers", { count: others.length })}`;
}

/** Who asks: the key when there is one, since that is what a person can take back. */
export const askerOf = (t: Translate, { apiKey, askedBy }: Approval): string =>
  apiKey === null ? askedBy : t("approvals.key", { key: apiKey });

/** Why a call that was approved did not go through. Null when it did, or was never made. */
export function failureOf(t: Translate, call: ApprovalCall): string | null {
  const failure = approvalFailure(call);
  return failure === null
    ? null
    : describeError({ ...failure, message: failure.message ?? t("approvals.noAnswer") }, t);
}

const TONES: Record<ApprovalStatus, Tone> = {
  waiting: "busy",
  running: "busy",
  done: "ok",
  failed: "bad",
  refused: "off",
  withdrawn: "off",
  expired: "off",
};

export const approvalTone = ({ status }: Approval): Tone => TONES[status];
