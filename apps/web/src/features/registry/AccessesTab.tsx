import {
  MAX_REGISTRY_ACCESSES,
  type RegistryAccess,
  type RegistryAccessWithPassword,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  ErrorState,
  Lamp,
  RetentionSummary,
  SectionIntro,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../ui";
import { useProjectRole } from "../auth/identity";
import { useServiceParams } from "../services/api";
import { AccessDialog } from "./AccessDialog";
import { accessesQuery, registryApi, registryKey, registryQuery } from "./api";
import { formatDay } from "./dates";
import { PasswordDialog } from "./PasswordDialog";

const PAGE = "px-4 py-6 md:px-6 lg:px-8";
const SHOWN_IMAGES = 3;

type Asked = { access: RegistryAccess; to: "change" | "renew" | "remove" };

function Images({ images }: { images: readonly string[] }) {
  const { t } = useTranslation("registry");
  const more = images.slice(SHOWN_IMAGES);
  return (
    <span className="grid gap-0.5 font-mono text-xs">
      {images.slice(0, SHOWN_IMAGES).map((image) => (
        <span key={image} className={image === "*" ? "font-sans" : "[overflow-wrap:anywhere]"}>
          {image === "*" ? t("accesses.everyImage") : image}
        </span>
      ))}
      {more.length > 0 && (
        <span className="font-sans text-muted" title={more.join("\n")}>
          {t("accesses.moreImages", { count: more.length })}
        </span>
      )}
    </span>
  );
}

function AccessRow({ access, ask }: { access: RegistryAccess; ask: (to: Asked["to"]) => void }) {
  const { t, i18n } = useTranslation("registry");
  const { name, images, level, expiresAt, ended, passwordSince } = access;
  const until =
    expiresAt === null ? (
      t("accesses.always")
    ) : (
      <span title={formatDateTime(expiresAt, i18n.language)}>
        {ended
          ? t("accesses.endedOn", { when: formatDay(expiresAt, i18n.language) })
          : formatDay(expiresAt, i18n.language)}
      </span>
    );
  return (
    <TR>
      <TD className="py-2">
        <span className="flex items-center gap-2">
          <Lamp state={ended ? "stopped" : "running"} label={t(ended ? "accesses.ended" : "accesses.open")} />
          <span className="font-mono text-sm [overflow-wrap:anywhere]">{name}</span>
        </span>
        <span className="mt-1 grid gap-0.5 pl-4.5 text-xs text-muted md:hidden">
          <span>{t(`levels.${level}`)}</span>
          <Images images={images} />
          <span>{until}</span>
        </span>
      </TD>
      <TD className="py-2 max-md:hidden">
        <Images images={images} />
      </TD>
      <TD className="whitespace-nowrap max-md:hidden">{t(`levels.${level}`)}</TD>
      <TD className="whitespace-nowrap max-md:hidden">{until}</TD>
      <TD className="whitespace-nowrap max-lg:hidden">
        <span title={formatDateTime(passwordSince, i18n.language)}>
          {t("accesses.passwordMade", { when: formatRelativeTime(passwordSince, i18n.language) })}
        </span>
      </TD>
      <TD className="w-0 text-right">
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t("accesses.actions", { name })}
            className="inline-flex size-8 items-center justify-center rounded-sm text-muted hover:bg-wash hover:text-ink data-[state=open]:bg-wash"
          >
            <MoreHorizontal aria-hidden="true" className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={() => ask("change")}>{t("accesses.change")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => ask("renew")}>{t("accesses.renew.action")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={() => ask("remove")}>
              {t("accesses.remove.action")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </TD>
    </TR>
  );
}

function Accesses() {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const { data, isError, error, refetch } = useQuery(accessesQuery(project, service));
  const { data: overview } = useQuery(registryQuery(project, service));
  const [creating, setCreating] = useState(false);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [made, setMade] = useState<RegistryAccessWithPassword | null>(null);

  // One that could not be read again stays as it was: a password shown once may be in front of it.
  if (data === undefined) {
    return isError ? (
      <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
    ) : (
      <Skeleton className="h-32 max-w-[1100px]" />
    );
  }

  const address = overview?.address ?? null;
  const addresses = address === null ? [] : [address, ...(overview?.otherAddresses ?? [])];
  const { accesses } = data;
  const about = asked?.access;
  const asks = (to: Asked["to"]) => asked?.to === to;
  const close = (open: boolean) => !open && setAsked(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: registryKey(project, service) });
  const create = (
    <Button
      variant="primary"
      icon={<Plus aria-hidden="true" className="size-4" />}
      disabledReason={
        accesses.length >= MAX_REGISTRY_ACCESSES
          ? t("accesses.tooMany", { count: MAX_REGISTRY_ACCESSES })
          : undefined
      }
      onClick={() => setCreating(true)}
    >
      {t("accesses.new")}
    </Button>
  );

  return (
    <div className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-4">
      {accesses.length === 0 ? (
        <EmptyState
          illustration="no-services"
          title={t("accesses.empty.title")}
          description={t("accesses.empty.description")}
          action={create}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <SectionIntro
              pictogram="access"
              title={t("accesses.title")}
              description={t("accesses.description")}
            />
            {create}
          </div>
          <Table>
            <THead>
              <TR>
                <TH>{t("accesses.columns.name")}</TH>
                <TH className="max-md:hidden">{t("accesses.columns.images")}</TH>
                <TH className="max-md:hidden">{t("accesses.columns.level")}</TH>
                <TH className="max-md:hidden">{t("accesses.columns.until")}</TH>
                <TH className="max-lg:hidden">{t("accesses.columns.password")}</TH>
                <TH>
                  <span className="sr-only">{t("accesses.columns.actions")}</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {accesses.map((access) => (
                <AccessRow key={access.id} access={access} ask={(to) => setAsked({ access, to })} />
              ))}
            </TBody>
          </Table>
        </>
      )}
      <AccessDialog
        access={null}
        addresses={addresses}
        open={creating}
        onOpenChange={setCreating}
        onCreated={setMade}
      />
      <AccessDialog
        access={about ?? null}
        addresses={addresses}
        open={asks("change")}
        onOpenChange={close}
        onCreated={setMade}
      />
      <ConfirmDialog
        open={asks("renew")}
        onOpenChange={close}
        title={t("accesses.renew.title", { name: about?.name })}
        description={t("accesses.renew.description")}
        confirmLabel={t("accesses.renew.confirm")}
        onConfirm={async () => {
          if (about !== undefined) {
            setMade(await registryApi.renewPassword(project, service, about.id));
            await refresh();
          }
        }}
      />
      <ConfirmDialog
        open={asks("remove")}
        onOpenChange={close}
        title={t("accesses.remove.title", { name: about?.name })}
        confirmLabel={t("accesses.remove.confirm")}
        confirmText={about?.name}
        onConfirm={async () => {
          if (about !== undefined) {
            const { settings } = await registryApi.removeAccess(project, service, about.id, about.name);
            toast.success(t(`accesses.remove.done.${settings}`, { name: about.name }));
            await refresh();
          }
        }}
      >
        <RetentionSummary removed={t("accesses.remove.removed")} kept={t("accesses.remove.kept")} />
      </ConfirmDialog>
      <PasswordDialog made={made} address={address} onClose={() => setMade(null)} />
    </div>
  );
}

/** Who can download or send what, and until when. Only those who may change it see the list. */
export function AccessesTab() {
  const { t } = useTranslation("registry");
  const { project } = useServiceParams();
  const role = useProjectRole(project);
  return (
    <div className={PAGE}>
      {role === null ? (
        <Skeleton className="h-32 max-w-[1100px]" />
      ) : role === "admin" || role === "maintainer" ? (
        <Accesses />
      ) : (
        <EmptyState
          illustration="no-services"
          title={t("accesses.reserved.title")}
          description={t("accesses.reserved.description")}
        />
      )}
    </div>
  );
}
