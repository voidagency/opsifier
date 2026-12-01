import type { AccountSession } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Monitor, Smartphone, SquareTerminal } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { Badge, Button, ConfirmDialog, ErrorState, Skeleton, toast } from "../../ui";
import { authApi } from "../auth/session";
import { describeBrowser, sessionsQuery } from "./sessions";

const icons = { browser: Monitor, "command-line": SquareTerminal, mobile: Smartphone } as const;

/** What a person recognises a session by: the app or command line by its device, a browser by its name. */
function useSessionLabel(): (session: AccountSession) => string {
  const { t } = useTranslation("settings");
  return (session) => {
    if (session.kind === "mobile") {
      return t("sessions.app", { client: session.client ?? "" });
    }
    if (session.kind === "command-line") {
      return t("sessions.commandLine", { client: session.client ?? "" });
    }
    const { browser, system } = describeBrowser(session.userAgent);
    if (browser !== null) {
      return system === null ? browser : t("sessions.browserOn", { browser, system });
    }
    return system === null ? t("sessions.browser") : t("sessions.browserOnSystem", { system });
  };
}

function SessionRow({
  session,
  label,
  onSignOut,
}: {
  session: AccountSession;
  label: string;
  onSignOut: () => void;
}) {
  const { t, i18n } = useTranslation("settings");
  const Icon = icons[session.kind];
  const used = session.lastUsedAt ?? session.createdAt;
  return (
    <li className="flex items-center gap-3 py-2.5">
      <Icon aria-hidden="true" className="size-4 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm">{label}</p>
        <p className="text-xs text-muted">
          {session.current ? (
            t("sessions.now")
          ) : (
            <time dateTime={used} title={formatDateTime(used, i18n.language)}>
              {t("sessions.lastUsed", { when: formatRelativeTime(used, i18n.language) })}
            </time>
          )}
          {session.ip !== null && ` · ${session.ip}`}
        </p>
      </div>
      {session.current ? (
        <Badge tone="ok">{t("sessions.current")}</Badge>
      ) : (
        <Button size="sm" variant="ghost" aria-label={t("sessions.signOutOf", { label })} onClick={onSignOut}>
          {t("sessions.signOut")}
        </Button>
      )}
    </li>
  );
}

/** The browsers, command lines and phones signed in to this account, any of them signed out in one go. */
export function SessionList() {
  const { t } = useTranslation(["settings", "common"]);
  const queryClient = useQueryClient();
  const label = useSessionLabel();
  const { data, isPending, isError, error, refetch } = useQuery(sessionsQuery);
  const [ending, setEnding] = useState<AccountSession | null>(null);

  const signOut = async () => {
    if (ending === null) {
      return false;
    }
    await authApi.endSession(ending.id);
    await queryClient.invalidateQueries({ queryKey: sessionsQuery.queryKey });
    toast.success(t("sessions.signedOut"));
    return true;
  };

  if (isPending) {
    return <Skeleton className="h-24" />;
  }
  if (isError) {
    return <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />;
  }
  return (
    <>
      <ul className="divide-y">
        {data.sessions.map((session) => (
          <SessionRow
            key={session.id}
            session={session}
            label={label(session)}
            onSignOut={() => setEnding(session)}
          />
        ))}
      </ul>
      <ConfirmDialog
        open={ending !== null}
        onOpenChange={(open) => !open && setEnding(null)}
        title={t("sessions.signOutTitle")}
        description={ending === null ? undefined : t("sessions.signOutDescription", { label: label(ending) })}
        confirmLabel={t("sessions.signOut")}
        onConfirm={signOut}
      />
    </>
  );
}
