import {
  type ActionEntry,
  type FileSource,
  fileSourceActionTypes,
  MAX_FILE_SOURCES,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Button, ConfirmDialog, ErrorState, SectionIntro, Skeleton, toast } from "../../ui";
import { useProjectRole } from "../auth/identity";
import { useServiceParams } from "../services/api";
import { LiveActionPanel, useActionLog, useLiveAction } from "../services/LiveAction";
import { AddHostDialog } from "../settings/server/KnownHostsPage";
import { fileSourcesApi, fileSourcesQuery } from "./api";
import { CopyDialog } from "./CopyDialog";
import { SourceDialog } from "./SourceDialog";
import { SourceRow } from "./SourceRow";

const TYPES = [fileSourceActionTypes.compare, fileSourceActionTypes.copy];

type Pending =
  | { kind: "add" }
  | { kind: "edit"; source: FileSource }
  | { kind: "remove"; source: FileSource }
  | { kind: "copy"; source: FileSource }
  | { kind: "trust"; source: FileSource };

/** The Storage tab's section for what a volume takes from other servers, whatever they run. */
export function FileSourcesSection() {
  const { t } = useTranslation(["file-sources", "common"]);
  const { project, service } = useServiceParams();
  const role = useProjectRole(project);
  const queryClient = useQueryClient();
  const query = fileSourcesQuery(project, service);
  const { data, isPending, isError, error, refetch } = useQuery(query);
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: fileSourcesQuery(project, service).queryKey }),
    [queryClient, project, service],
  );
  const { live, run } = useLiveAction({ project, service, types: TYPES, onEnd: refresh });
  const { openLog, logDialog } = useActionLog();
  const [pending, setPending] = useState<Pending | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ id: string; title: string; reason: string | null } | null>(null);
  const close = () => setPending(null);

  /** Stays with a source until what was asked of it is over, and keeps why when that went wrong. */
  const follow = async (
    source: FileSource,
    request: () => Promise<ActionEntry>,
    said: { done: string; failed: string },
  ) => {
    setAsked(source.id);
    setFailure(null);
    try {
      const { status, error: reason } = await run(request);
      if (status === "succeeded") {
        toast.success(said.done);
      } else if (status !== "cancelled") {
        setFailure({ id: source.id, title: said.failed, reason });
      }
    } catch (cause) {
      setFailure({ id: source.id, title: said.failed, reason: errorMessage(cause, t) });
    } finally {
      setAsked(null);
    }
  };

  if (isPending) {
    return (
      <Frame>
        <Skeleton className="h-6" />
      </Frame>
    );
  }
  if (isError) {
    return (
      <Frame>
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      </Frame>
    );
  }

  const { items, volumes } = data;
  const mayChange = role === "admin" || role === "maintainer";
  const changeRefused = mayChange ? (live === null ? undefined : t("refused.busy")) : t("refused.role");
  const compareRefused =
    role === "viewer" ? t("refused.viewer") : live === null ? undefined : t("refused.busy");
  const addRefused =
    changeRefused ??
    (volumes.length === 0
      ? t("refused.noVolume")
      : items.length >= MAX_FILE_SOURCES
        ? t("refused.tooMany", { count: MAX_FILE_SOURCES })
        : undefined);

  const panel =
    live === null ? null : (
      <LiveActionPanel
        live={live}
        title={t(live.type === fileSourceActionTypes.copy ? "working.copy" : "working.compare")}
        stopLabel={t("working.stop")}
      />
    );
  // Work asked for somewhere else names no source, so it is drawn under them all.
  const worked = asked ?? (items.length === 1 ? (items[0]?.id ?? null) : null);

  return (
    <Frame>
      <div className="grid min-w-0 gap-4">
        {items.length > 0 && (
          <ul className="border-y">
            {items.map((source) => (
              <SourceRow
                key={source.id}
                source={source}
                working={worked === source.id ? panel : null}
                failure={failure?.id === source.id ? failure : null}
                compareRefused={compareRefused}
                changeRefused={changeRefused}
                onTrust={role === "admin" ? () => setPending({ kind: "trust", source }) : undefined}
                onCompare={() =>
                  follow(source, () => fileSourcesApi.compare(project, service, source.id), {
                    done: t("compared"),
                    failed: t("compareFailed"),
                  })
                }
                onCopy={() => setPending({ kind: "copy", source })}
                onEdit={() => setPending({ kind: "edit", source })}
                onRemove={() => setPending({ kind: "remove", source })}
                onLog={openLog}
              />
            ))}
          </ul>
        )}
        {worked === null && panel}
        <Button
          className="w-fit"
          icon={<Plus aria-hidden="true" className="size-4" />}
          disabledReason={addRefused}
          onClick={() => setPending({ kind: "add" })}
        >
          {t("add")}
        </Button>
      </div>

      {(pending?.kind === "add" || pending?.kind === "edit") && (
        <SourceDialog
          project={project}
          service={service}
          volumes={volumes}
          editing={pending.kind === "edit" ? pending.source : undefined}
          onClose={close}
          onSaved={refresh}
        />
      )}
      {pending?.kind === "copy" && (
        <CopyDialog
          project={project}
          service={service}
          source={pending.source}
          onClose={close}
          onStarted={(action) =>
            follow(pending.source, async () => action, {
              done: t("copyDone"),
              failed: t("copyFailed"),
            })
          }
        />
      )}
      {pending?.kind === "trust" && (
        <AddHostDialog
          open
          onOpenChange={(open) => !open && close()}
          target={pending.source}
          onTrusted={refresh}
        />
      )}
      <ConfirmDialog
        open={pending?.kind === "remove"}
        onOpenChange={(open) => !open && close()}
        title={t("remove.title")}
        description={
          pending?.kind === "remove" ? t("remove.description", { user: pending.source.user }) : undefined
        }
        confirmLabel={t("remove.confirm")}
        onConfirm={async () => {
          if (pending?.kind === "remove") {
            await fileSourcesApi.remove(project, service, pending.source.id);
            await refresh();
            toast.success(t("remove.done"));
          }
        }}
      />
      {logDialog}
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation("file-sources");
  return (
    <section className="grid gap-x-10 gap-y-4 border-t px-4 py-6 md:px-6 lg:grid-cols-[minmax(0,260px)_minmax(0,720px)] lg:px-8">
      <SectionIntro pictogram="node" title={t("title")} description={t("description")} />
      {children}
    </section>
  );
}
