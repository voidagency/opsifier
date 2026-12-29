import type { PanelUser } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatDate } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Button, Muted, Row, Section, Separator, StatusDot } from "../../ui/components";
import { SearchField } from "../../ui/kit/fields";
import { confirm } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";

/** Who can sign in to the panel, and what each of them reaches. */
export function AccountsPage() {
  const { t } = useI18n();
  const { identity } = useServer();
  const [words, setWords] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const list = useServerQuery(["users"], (api) => api.users());
  const chosen = list.data?.users.find(({ id }) => id === open);
  const wanted = words.trim().toLowerCase();
  return (
    <PulledScreen queries={[list]}>
      <Muted>{t("panel.accounts.lead")}</Muted>
      <QueryPart query={list}>
        {({ users }) => (
          <>
            {users.length > 8 ? (
              <SearchField value={words} onChange={setWords} placeholder={t("panel.accounts.search")} />
            ) : null}
            <Section footer={t("panel.accounts.hint")}>
              <Rows
                items={users.filter(({ email, name }) =>
                  `${email} ${name ?? ""}`.toLowerCase().includes(wanted),
                )}
                keyOf={({ id }) => id}
                empty={t("panel.accounts.none")}
              >
                {(user) => (
                  <Row
                    title={user.name === null || user.name === "" ? user.email : user.name}
                    subtitle={[
                      user.name === null || user.name === "" ? null : user.email,
                      user.id === identity?.user?.id ? t("panel.accounts.you") : null,
                      user.active ? null : t("panel.accounts.off"),
                    ]
                      .filter((part) => part !== null)
                      .join(" · ")}
                    left={<StatusDot tone={user.active ? "ok" : "off"} />}
                    right={
                      <Muted>
                        {user.owner ? t("panel.accounts.owner") : t(`panel.accounts.roles.${user.role}`)}
                      </Muted>
                    }
                    onPress={() => setOpen(user.id)}
                  />
                )}
              </Rows>
            </Section>
          </>
        )}
      </QueryPart>
      {chosen === undefined ? null : <AccountSheet user={chosen} onClose={() => setOpen(null)} />}
    </PulledScreen>
  );
}

type Change = "makeAdmin" | "makeMember" | "deactivate" | "reactivate";

function AccountSheet({ user, onClose }: { user: PanelUser; onClose: () => void }) {
  const { t, language } = useI18n();
  const { identity } = useServer();
  const may = useMay();
  // Nobody changes their own account from here, nor the owner's.
  const theirs = !user.owner && user.id !== identity?.user?.id;
  const change = useCall(
    (api, kind: Change) =>
      kind === "deactivate" || kind === "reactivate"
        ? api.setUserActive(user.id, kind === "reactivate")
        : api.updateUser(user.id, {
            email: user.email,
            role: kind === "makeAdmin" ? "admin" : "member",
            projects: user.projects,
          }),
    { refresh: [["users"]], done: t("panel.accounts.saved") },
  );
  const ask = async (kind: Exclude<Change, "reactivate">) => {
    const sure = await confirm(t, {
      title: t(`panel.accounts.${kind}Title`, { email: user.email }),
      body: t(`panel.accounts.${kind}Body`),
      action: t(`panel.accounts.${kind}`),
      destructive: kind !== "makeAdmin",
    });
    if (sure) {
      change.mutate(kind);
    }
  };
  const press = (kind: Exclude<Change, "reactivate">) => () => {
    ask(kind).catch(() => undefined);
  };
  const reach =
    user.role === "admin" || user.allProjects !== null
      ? t("panel.accounts.everyProject")
      : user.projects.length === 0
        ? t("panel.accounts.noProject")
        : t("panel.accounts.projects", { count: user.projects.length });
  return (
    <Sheet title={user.name === null || user.name === "" ? user.email : user.name} onClose={onClose}>
      <Section>
        <Row
          title={user.email}
          subtitle={[
            user.owner ? t("panel.accounts.owner") : t(`panel.accounts.roles.${user.role}`),
            user.active ? null : t("panel.accounts.off"),
          ]
            .filter((part) => part !== null)
            .join(" · ")}
        />
        <Separator />
        <Row title={reach} subtitle={user.projects.map(({ project }) => project).join(", ") || undefined} />
        <Separator />
        <Row
          title={t("panel.accounts.twoFactor")}
          right={<Muted>{t(user.twoFactorEnabled ? "panel.accounts.on" : "panel.accounts.notOn")}</Muted>}
        />
        <Separator />
        <Row title={t("panel.accounts.keys")} right={<Muted>{String(user.apiKeyCount)}</Muted>} />
        <Separator />
        <Row
          title={t("panel.accounts.created")}
          right={<Muted>{formatDate(user.createdAt, language)}</Muted>}
        />
      </Section>
      {theirs && user.active && may("updateUser") ? (
        <Button
          label={t(user.role === "admin" ? "panel.accounts.makeMember" : "panel.accounts.makeAdmin")}
          variant="secondary"
          loading={change.isPending}
          onPress={press(user.role === "admin" ? "makeMember" : "makeAdmin")}
        />
      ) : null}
      {theirs && may("setUserActive") ? (
        user.active ? (
          <Button
            label={t("panel.accounts.deactivate")}
            variant="danger"
            loading={change.isPending}
            onPress={press("deactivate")}
          />
        ) : (
          <Button
            label={t("panel.accounts.reactivate")}
            loading={change.isPending}
            onPress={() => change.mutate("reactivate")}
          />
        )
      ) : null}
    </Sheet>
  );
}
