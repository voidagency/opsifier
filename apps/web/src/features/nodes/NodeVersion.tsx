import type { ActionEntry, ManagedNode } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { type BannerTone, Button, FormBanner, toast } from "../../ui";
import { ActionLogDialog } from "../activity/ActionLogDialog";
import { getAction, updateStatusQuery } from "../panel-update/api";
import { RollbackDialog } from "../panel-update/RollbackDialog";
import { nodesApi, nodesKey } from "./api";

const tones: Readonly<Record<string, BannerTone>> = { running: "info", failed: "error" };

/** The way back of a node whose panel went back to an earlier version, when it still has one. */
function GoBack({ node, version }: { node: string; version: string }) {
  const { t } = useTranslation("nodes");
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const { data: status } = useQuery(updateStatusQuery(node));
  if (status?.rollback?.version !== version) {
    return null;
  }
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        {t("version.back", { version })}
      </Button>
      <RollbackDialog
        status={status}
        node={node}
        open={open}
        onOpenChange={setOpen}
        onStarted={() => {
          setOpen(false);
          toast.success(t("version.started", { node, version }));
          void queryClient.invalidateQueries({ queryKey: nodesKey });
        }}
      />
    </>
  );
}

/**
 * A node on another version than its panel: what that keeps it from, where it is on its way there, and
 * what a person can do about it.
 */
export function NodeVersion({ node }: { node: ManagedNode }) {
  const { t } = useTranslation(["nodes", "common"]);
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<"update" | "log" | null>(null);
  const [log, setLog] = useState<ActionEntry | null>(null);
  if (node.current || node.version === null) {
    return null;
  }
  const update = node.details?.update ?? null;
  const state = update?.state ?? "other";
  const actionId = update?.actionId ?? null;

  const run = async (what: "update" | "log", work: () => Promise<void>) => {
    setPending(what);
    try {
      await work();
    } catch (failure) {
      toast.error(errorMessage(failure, t));
    } finally {
      setPending(null);
    }
  };

  return (
    <FormBanner
      tone={tones[state] ?? "warning"}
      title={t(`version.${state}.title`, { from: node.version, to: update?.version })}
    >
      <p className="max-w-[70ch]">{t(`version.${state}.description`, { to: update?.version })}</p>
      {update !== null && update.error !== null && (
        <p className="mt-1 font-mono text-xs break-words whitespace-pre-wrap">{update.error}</p>
      )}
      <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
        {(state === "pending" || state === "failed") && node.status === "connected" && (
          <Button
            size="sm"
            pending={pending === "update"}
            onClick={() =>
              run("update", async () => {
                await nodesApi.followPanel(node.name);
                await queryClient.invalidateQueries({ queryKey: nodesKey });
              })
            }
          >
            {t(state === "failed" ? "version.again" : "version.now")}
          </Button>
        )}
        {state === "ahead" && node.status === "connected" && update !== null && (
          <GoBack node={node.name} version={update.version} />
        )}
        {actionId !== null && (
          <Button
            size="sm"
            variant={state === "failed" ? "ghost" : "secondary"}
            pending={pending === "log"}
            onClick={() => run("log", async () => setLog(await getAction(actionId)))}
          >
            {t("version.log")}
          </Button>
        )}
      </div>
      <ActionLogDialog action={log} onClose={() => setLog(null)} />
    </FormBanner>
  );
}
