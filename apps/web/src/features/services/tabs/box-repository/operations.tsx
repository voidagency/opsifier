import type { ActionEntry, BoxRepositoryLink, BoxWorkingCopy } from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../../../lib/forms";
import { FormBanner, toast } from "../../../../ui";

/** What the panels of this tab share to get something done in the box. */
export interface Operations {
  project: string;
  service: string;
  /** Asks for an Action and waits for its end. */
  run: (request: () => Promise<ActionEntry>) => Promise<ActionEntry>;
  openLog: (actionId: string) => Promise<void>;
}

export interface OperationFailure {
  message: string;
  /** Null when the request itself was refused, so that there is no output to look at. */
  actionId: string | null;
}

/** Does one thing at a time, and keeps why the last one didn't go through until the next is asked for. */
export function useOperation({ run }: Operations): {
  /** Answers whether it was done. */
  perform: (request: () => Promise<ActionEntry>, done: { title: string; hint?: string }) => Promise<boolean>;
  failure: OperationFailure | null;
} {
  const { t } = useTranslation("common");
  const [failure, setFailure] = useState<OperationFailure | null>(null);

  return {
    failure,
    perform: async (request, { title, hint }) => {
      setFailure(null);
      try {
        const { id, status, error } = await run(request);
        if (status === "succeeded") {
          toast.success(title, hint);
          return true;
        }
        if (status !== "cancelled") {
          setFailure({ message: error ?? "", actionId: id });
        }
      } catch (cause) {
        setFailure({ message: errorMessage(cause, t), actionId: null });
      }
      return false;
    },
  };
}

/** Why something didn't go through, next to where it was asked for. */
export function FailureBanner({
  title,
  failure,
  onLog,
}: {
  title: string;
  failure: OperationFailure | null;
  onLog: Operations["openLog"];
}) {
  const { t } = useTranslation("service-box-repository");
  if (failure === null) {
    return null;
  }
  const { message, actionId } = failure;
  return (
    <FormBanner title={title}>
      <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message}</span>
      {actionId !== null && (
        <>
          {" "}
          <button
            type="button"
            onClick={() => onLog(actionId)}
            className="underline underline-offset-2 hover:text-ink"
          >
            {t("log")}
          </button>
        </>
      )}
    </FormBanner>
  );
}

/** A key of the `reasons` texts: what has to be done first. */
export type Reason =
  | "operation"
  | "detached"
  | "notLinked"
  | "noKey"
  | "noToken"
  | "otherRepository"
  | "noCommit";

/** Why nothing can be committed to the branch that is checked out. */
export function whyNotChange({ operation, branch }: BoxWorkingCopy): Reason | null {
  if (operation !== null) {
    return "operation";
  }
  return branch === null ? "detached" : null;
}

/** What is missing to reach the repository. Over HTTPS, a public one can be read with nothing at all. */
export function whyNotReach(link: BoxRepositoryLink | null, writing = false): Reason | null {
  if (link === null) {
    return "notLinked";
  }
  if (link.transport === "ssh") {
    return link.sshKey === null ? "noKey" : null;
  }
  return writing && link.token === null ? "noToken" : null;
}

/** Why the branch that is checked out can't be brought up to date, or sent when `writing`. */
export function whyNotExchange(
  copy: BoxWorkingCopy,
  link: BoxRepositoryLink | null,
  writing = false,
): Reason | null {
  return (
    whyNotChange(copy) ??
    (writing && copy.head === null ? "noCommit" : null) ??
    whyNotReach(link, writing) ??
    (copy.matchesLink === false ? "otherRepository" : null)
  );
}
