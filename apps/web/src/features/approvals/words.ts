import {
  type Approval,
  type ApprovalCall,
  type ApprovalWhat,
  approvalFailure,
  approvalGroups,
  approvalWords,
  type SayApproval,
} from "@opsifier/contract";
import type { TFunction } from "i18next";
import { ApiError } from "../../lib/api";
import { errorMessage } from "../../lib/forms";
import type { VisualState } from "../../ui";

/** The risks of an exemption are told in the words of the page where a person makes one. */
const sayIn =
  (t: TFunction): SayApproval =>
  (sentence, vars) =>
    t(sentence.startsWith("risks.") ? `server-purpose:allowlist.${sentence}` : `approvals:${sentence}`, vars);

/** The words of one change: what it is, and what comes of it for the visitors. */
export const wordsOf = (t: TFunction, what: ApprovalWhat) => approvalWords(sayIn(t), what);

/** Says once what holds for several changes in a row. */
export const groupsOf = (t: TFunction, calls: readonly ApprovalCall[]) => approvalGroups(sayIn(t), calls);

/** Why a call that was approved did not go through. Null when it did, or was never made. */
export function failureOf(t: TFunction, call: ApprovalCall): string | null {
  const failure = approvalFailure(call);
  if (failure === null) {
    return null;
  }
  const { status, code, message, params } = failure;
  return errorMessage(new ApiError(status, code, message ?? t("approvals:noAnswer"), {}, params), t);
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
