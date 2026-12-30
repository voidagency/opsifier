import type { RegistryShare, RegistryShares } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../../lib/forms";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ErrorState,
  SectionIntro,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../../ui";
import { useServiceParams } from "../../services/api";
import { registryKey } from "../api";
import { ImageNames } from "../ImageNames";
import { saveShare, sharesQuery } from "./api";
import { ShareDialog } from "./ShareDialog";

type Asked = { share: RegistryShare; to: "change" | "take-back" };

function ShareRow({
  share,
  mayChange,
  ask,
}: {
  share: RegistryShare;
  mayChange: boolean;
  ask: (to: Asked["to"]) => void;
}) {
  const { t } = useTranslation("registry");
  const project = share.project ?? t("shares.everyProject");
  const services =
    share.services === 0 ? t("shares.noService") : t("shares.count", { count: share.services });
  return (
    <TR>
      <TD className="py-2">
        <span className={share.project === null ? "text-sm" : "font-mono text-sm [overflow-wrap:anywhere]"}>
          {project}
        </span>
        <span className="mt-1 grid gap-0.5 text-xs text-muted md:hidden">
          <ImageNames images={share.images} />
          <span>{services}</span>
        </span>
      </TD>
      <TD className="py-2 max-md:hidden">
        <ImageNames images={share.images} />
      </TD>
      <TD className="whitespace-nowrap max-md:hidden">{services}</TD>
      <TD className="w-0 text-right">
        {mayChange && (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={t("shares.actionsFor", { project })}
              className="inline-flex size-8 items-center justify-center rounded-sm text-muted hover:bg-wash hover:text-ink data-[state=open]:bg-wash"
            >
              <MoreHorizontal aria-hidden="true" className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => ask("change")}>{t("shares.change")}</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem destructive onSelect={() => ask("take-back")}>
                {t("shares.takeBack.action")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </TD>
    </TR>
  );
}

function ShareTable({ shares, ask }: { shares: RegistryShares; ask: ((asked: Asked) => void) | null }) {
  const { t } = useTranslation("registry");
  return (
    <Table>
      <THead>
        <TR>
          <TH>{t("shares.columns.project")}</TH>
          <TH className="max-md:hidden">{t("shares.columns.images")}</TH>
          <TH className="max-md:hidden">{t("shares.columns.services")}</TH>
          <TH>
            <span className="sr-only">{t("shares.columns.actions")}</span>
          </TH>
        </TR>
      </THead>
      <TBody>
        {shares.shares.map((share) => (
          <ShareRow
            // A project may be named anything but this.
            key={share.project ?? "*"}
            share={share}
            mayChange={ask !== null}
            ask={(to) => ask?.({ share, to })}
          />
        ))}
      </TBody>
    </Table>
  );
}

/** The projects of this panel whose services take images here with no password, and which images. */
export function SharedProjects() {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const { data, isError, error, refetch } = useQuery(sharesQuery(project, service));
  const [opening, setOpening] = useState(false);
  const [asked, setAsked] = useState<Asked | null>(null);

  if (data === undefined) {
    return isError ? (
      <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
    ) : (
      <Skeleton className="h-24 max-w-[1100px]" />
    );
  }

  const shared = new Set(data.shares.map((share) => share.project));
  const canOpen =
    (data.everywhere && !shared.has(null)) || data.projects.some((candidate) => !shared.has(candidate));
  const addresses = data.addresses.map(({ host }) => host);
  const about = asked?.share;
  const relying = about?.relying ?? 0;
  const close = (open: boolean) => !open && setAsked(null);

  return (
    <section className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionIntro pictogram="template" title={t("shares.title")} description={t("shares.description")} />
        <Button
          icon={<Plus aria-hidden="true" className="size-4" />}
          disabledReason={canOpen ? undefined : t("shares.noProject")}
          onClick={() => setOpening(true)}
        >
          {t("shares.new")}
        </Button>
      </div>
      {data.shares.length === 0 ? (
        data.hidden === 0 && <p className="border-y py-3 text-sm text-muted">{t("shares.none")}</p>
      ) : (
        <ShareTable shares={data} ask={setAsked} />
      )}
      {(data.hidden > 0 || data.missing.length > 0) && (
        <div className="grid gap-1 text-xs text-muted">
          {data.hidden > 0 && <p>{t("shares.hidden", { count: data.hidden })}</p>}
          {data.missing.length > 0 && <p>{t("shares.missing", { servers: data.missing.join(", ") })}</p>}
        </div>
      )}
      <ShareDialog
        share={null}
        projects={data.projects.filter((candidate) => !shared.has(candidate))}
        everywhere={data.everywhere && !shared.has(null)}
        addresses={addresses}
        open={opening}
        onOpenChange={setOpening}
      />
      <ShareDialog
        share={about ?? null}
        projects={[]}
        everywhere={false}
        addresses={addresses}
        open={asked?.to === "change"}
        onOpenChange={close}
      />
      <ConfirmDialog
        open={asked?.to === "take-back"}
        onOpenChange={close}
        title={
          about?.project === null
            ? t("shares.takeBack.everyTitle")
            : t("shares.takeBack.title", { project: about?.project })
        }
        description={about?.project === null ? t("shares.takeBack.everyDescription") : undefined}
        confirmLabel={t("shares.takeBack.confirm")}
        onConfirm={async () => {
          if (about !== undefined) {
            await saveShare(project, service, { project: about.project, images: [] });
            toast.success(t("shares.takeBack.done", { project: about.project ?? t("shares.everyProject") }));
            await queryClient.invalidateQueries({ queryKey: registryKey(project, service) });
          }
        }}
      >
        <div className="grid gap-2 text-sm">
          <p>
            {relying === 0
              ? t("shares.takeBack.notRelying")
              : t("shares.takeBack.relying", { count: relying })}
          </p>
          {data.missing.length > 0 && (
            <p className="text-muted">{t("shares.missing", { servers: data.missing.join(", ") })}</p>
          )}
        </div>
      </ConfirmDialog>
    </section>
  );
}
