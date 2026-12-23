import type { ManagedNode, NodeProblemCode } from "@opsifier/contract";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FormBanner } from "../../ui";

/** Those the panel does not get over by trying again: somebody has to look first. */
const NEEDS_SOMEBODY: ReadonlySet<NodeProblemCode> = new Set([
  "identity_changed",
  "key_refused",
  "wrong_engine",
  "ssh_failed",
]);

/** What keeps a node away, what to do about it, and the buttons that do it. */
export function NodeProblem({ node, children }: { node: ManagedNode; children?: ReactNode }) {
  const { t } = useTranslation("nodes");
  const problem = node.details?.problem ?? null;
  if (problem === null) {
    return null;
  }
  return (
    <FormBanner
      tone={NEEDS_SOMEBODY.has(problem.code) ? "error" : "warning"}
      title={t(`problem.${problem.code}.title`)}
    >
      <p className="max-w-[70ch]">
        {t(`problem.${problem.code}.description`, {
          address: node.details?.address ?? "–",
          port: node.details?.port ?? 22,
        })}
      </p>
      {problem.detail !== null && (
        <p className="mt-1 font-mono text-xs break-words whitespace-pre-wrap">{problem.detail}</p>
      )}
      {children !== undefined && <div className="mt-2 flex flex-wrap gap-2">{children}</div>}
    </FormBanner>
  );
}
