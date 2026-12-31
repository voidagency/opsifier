import type { Approval } from "@opsifier/contract";
import { useMay, useServerQuery } from "../../state/use-server-query";

const NONE: readonly Approval[] = [];

/** What programs wait for this person to answer: asked for as long as the app is open, on any tab. */
export function useWaitingApprovals(): readonly Approval[] {
  const may = useMay();
  const { data } = useServerQuery(["approvals", "waiting"], (api) => api.approvals({ waiting: true }), {
    enabled: may("approvals"),
    refetchInterval: 60_000,
  });
  return data?.approvals.filter(({ canAnswer }) => canAnswer) ?? NONE;
}
