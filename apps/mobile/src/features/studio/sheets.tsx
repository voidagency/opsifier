import { ClientError, type ServiceRef, studioProjectName } from "@opsifier/client";
import {
  type AddStudioProjectRequest,
  type CreatedStudioGuestLink,
  gitHostLabel,
  goesWithStudioApp,
  offeredBranch,
  type StudioApp,
  type StudioAppDetail,
  type StudioLook,
  type StudioVersion,
} from "@opsifier/contract";
import { useRouter } from "expo-router";
import { Fragment, type ReactNode, useState } from "react";
import { ActivityIndicator, Share, StyleSheet, Text, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { formatDate, formatMoment, formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useCall, useFollowAction, useServerQuery } from "../../state/use-server-query";
import { Button, EmptyRow, ErrorView, Muted, Row, Section, Separator } from "../../ui/components";
import { CopyRow } from "../../ui/kit/controls";
import { ChoiceRows, SwitchRow, TextField, TickRows } from "../../ui/kit/fields";
import { confirm, showMenu } from "../../ui/kit/menu";
import { ConfirmByName, Sheet } from "../../ui/kit/sheet";
import { routes } from "../../ui/navigation";
import { space, usePalette } from "../../ui/theme";
import { onlySite, withServer } from "./add-project";
import { studioKeys } from "./queries";

/** What a list shows while it is read, or when it could not be. */
function Waiting({
  query,
  children,
}: {
  query: { isPending: boolean; isError: boolean; error: unknown; refetch: () => Promise<unknown> };
  children: ReactNode;
}) {
  const palette = usePalette();
  if (query.isPending) {
    return <ActivityIndicator style={styles.waiting} color={palette.muted} />;
  }
  return query.isError ? <ErrorView error={query.error} onRetry={() => query.refetch()} /> : children;
}

/**
 * Copies a repository for the agent, and opens it once its preview is made. When each project has an agent
 * of its own, the panel looks at the repository first, and asks which site the preview shows if it has several.
 */
export function AddProjectSheet({ own, onClose }: { own: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("");
  const [found, setFound] = useState<StudioLook | null>(null);
  const [chosen, setChosen] = useState(0);
  const asked = {
    repository: repository.trim(),
    ...(branch.trim() === "" ? {} : { branch: branch.trim() }),
  };
  const add = useCall(
    (api, more: Partial<AddStudioProjectRequest>) => api.studio.addProject({ ...asked, ...more }),
    {
      refresh: [studioKeys.overview],
      done: (app) =>
        app.site === null
          ? t("studio.add.done", { name: studioProjectName(app) })
          : t("studio.add.doneSite", {
              name: studioProjectName(app),
              site: `${app.site.project}/${app.site.service}`,
            }),
      onDone: (app) => {
        onClose();
        router.push(routes.studio(server.id, app.project, app.service));
      },
    },
  );
  const look = useCall((api) => api.studio.look(asked), {
    onDone: (answer) => {
      const only = onlySite(answer);
      if (only === null) {
        setChosen(0);
        setFound(answer);
      } else {
        add.mutate(withServer(answer, only));
      }
    },
    // A panel from before this looks by itself as it adds the project.
    onError: (error) => {
      const before = error instanceof ClientError && error.status === 404;
      if (before) {
        add.mutate({});
      }
      return before;
    },
  });
  const working = add.isPending ? <Muted>{t("studio.add.working")}</Muted> : null;

  if (found !== null) {
    const server = found.servers[chosen];
    const pushTo = offeredBranch(found, server);
    return (
      <Sheet
        title={found.repository.label}
        onClose={onClose}
        footer={
          server === undefined ? (
            <Button label={t("studio.add.back")} onPress={() => setFound(null)} />
          ) : (
            <Button
              label={t("studio.add.submit")}
              loading={add.isPending}
              onPress={() => add.mutate(withServer(found, server))}
            />
          )
        }
      >
        {server === undefined ? (
          <Muted>{t("studio.add.noServer")}</Muted>
        ) : (
          <>
            <Section title={t("studio.add.runs")}>
              <ChoiceRows
                options={found.servers.map((one, index) => ({
                  value: index,
                  label: `${one.framework ?? one.setup?.command ?? ""} · ${one.directory || t("studio.add.atRoot")}`,
                }))}
                value={chosen}
                onChange={setChosen}
              />
            </Section>
            <Muted>
              {pushTo === null
                ? t("studio.add.direct", { branch: found.branch })
                : t("studio.add.ownBranch", {
                    branch: pushTo,
                    from: found.branch,
                    host: gitHostLabel(found.repository.host),
                  })}
            </Muted>
          </>
        )}
        {working}
      </Sheet>
    );
  }
  return (
    <Sheet
      title={t("studio.add.title")}
      onClose={onClose}
      footer={
        <Button
          label={t("studio.add.submit")}
          loading={look.isPending || add.isPending}
          disabled={repository.trim() === ""}
          onPress={() => (own ? look.mutate() : add.mutate({}))}
        />
      }
    >
      <Muted>{t("studio.add.lead")}</Muted>
      <TextField
        label={t("studio.add.repository")}
        hint={t(own ? "studio.add.repositoryHint" : "studio.add.repositoryHintShared")}
        value={repository}
        onChangeText={setRepository}
        keyboardType="url"
        autoFocus
      />
      <TextField
        label={t("studio.add.branch")}
        hint={t("studio.add.branchHint")}
        value={branch}
        onChangeText={setBranch}
        placeholder="main"
      />
      {look.isPending ? <Muted>{t("studio.add.looking")}</Muted> : working}
    </Sheet>
  );
}

/** The project's conversations: one to go on with, or a new one. */
export function ConversationsSheet({
  app,
  selected,
  onSelect,
  onClose,
}: {
  app: StudioAppDetail;
  selected: string | null;
  onSelect: (id: string | null) => void;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const choose = (id: string | null) => {
    onSelect(id);
    onClose();
  };
  return (
    <Sheet
      title={t("studio.conversation.all")}
      onClose={onClose}
      footer={<Button label={t("studio.conversation.new")} onPress={() => choose(null)} />}
    >
      <Section title={studioProjectName(app)}>
        {app.conversations.length === 0 ? (
          <EmptyRow text={t("studio.noConversation")} />
        ) : (
          app.conversations.map((one, index) => (
            <Fragment key={one.id}>
              {index > 0 ? <Separator /> : null}
              <Row
                title={one.title ?? t("studio.untitled")}
                subtitle={[
                  formatRelative(one.updatedAt, language),
                  one.createdBy,
                  one.readOnly ? t("studio.conversation.readOnlyTag") : null,
                ]
                  .filter((part) => part !== null)
                  .join(" · ")}
                tone={one.id === selected ? "accent" : undefined}
                onPress={() => choose(one.id)}
              />
            </Fragment>
          ))
        )}
      </Section>
    </Sheet>
  );
}

/** Each change the agent saved: an earlier one can be looked at, or brought back as a new one. */
export function VersionsSheet({
  target,
  app,
  blocked,
  onView,
  onRestore,
  onCurrent,
  onClose,
}: {
  target: ServiceRef;
  app: StudioAppDetail;
  blocked: boolean;
  onView: (version: StudioVersion) => void;
  onRestore: (version: StudioVersion) => void;
  onCurrent: () => void;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const versions = useServerQuery(studioKeys.versions(target), (api) => api.studio.versions(target));
  const act = (version: StudioVersion, current: boolean) => {
    const then = (what: () => void) => () => {
      onClose();
      what();
    };
    showMenu(
      t,
      current
        ? [
            app.viewing === null
              ? null
              : { label: t("studio.versions.back"), icon: "arrow-undo-outline", onPress: then(onCurrent) },
          ]
        : [
            version.sha === app.viewing?.sha
              ? null
              : {
                  label: t("studio.versions.view"),
                  icon: "eye-outline",
                  onPress: then(() => onView(version)),
                },
            {
              label: t("studio.versions.restore"),
              icon: "refresh-outline",
              onPress: then(() => onRestore(version)),
            },
          ],
      version.subject,
    );
  };
  return (
    <Sheet title={t("studio.versions.title")} onClose={onClose}>
      <Muted>{t(blocked ? "studio.versions.blocked" : "studio.versions.lead")}</Muted>
      <Waiting query={versions}>
        <Section title={studioProjectName(app)}>
          {versions.data === undefined || versions.data.versions.length === 0 ? (
            <EmptyRow
              text={t(versions.data?.asleep === true ? "studio.versions.asleep" : "studio.versions.none")}
            />
          ) : (
            versions.data.versions.map((version, index) => {
              const current = index === 0;
              const shown = version.sha === app.viewing?.sha;
              return (
                <Fragment key={version.sha}>
                  {current ? null : <Separator />}
                  <Row
                    title={version.subject === "" ? t("studio.versions.untitled") : version.subject}
                    subtitle={[
                      formatMoment(version.at, language),
                      current ? t("studio.versions.current") : null,
                      shown ? t("studio.versions.shown") : null,
                    ]
                      .filter((part) => part !== null)
                      .join(" · ")}
                    tone={shown ? "accent" : undefined}
                    onPress={
                      blocked || (current && app.viewing === null) ? undefined : () => act(version, current)
                    }
                  />
                </Fragment>
              );
            })
          )}
        </Section>
      </Waiting>
    </Sheet>
  );
}

const VALIDITIES = [7, 30, 90, null] as const;

/** The links that open the preview to someone without an account, and what they may do there. */
export function LinksSheet({
  target,
  name,
  onClose,
}: {
  target: ServiceRef;
  name: string;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const links = useServerQuery(studioKeys.links(target), (api) => api.studio.links(target));
  const [label, setLabel] = useState("");
  const [remarks, setRemarks] = useState(true);
  const [days, setDays] = useState<number | null>(30);
  const [made, setMade] = useState<CreatedStudioGuestLink | null>(null);
  const create = useCall((api) => api.studio.createLink(target, { label: label.trim(), remarks, days }), {
    refresh: [studioKeys.links(target)],
    onDone: (link) => {
      setMade(link);
      setLabel("");
    },
  });
  const remove = useCall(
    (api, link: { id: string; label: string }) => api.studio.deleteLink(target, link.id),
    {
      refresh: [studioKeys.links(target)],
      done: (_answer, link) => t("studio.links.removed", { label: link.label }),
      onDone: (_answer, link) => setMade((current) => (current?.id === link.id ? null : current)),
    },
  );
  return (
    <Sheet title={t("studio.links.title")} onClose={onClose}>
      <Muted>{t("studio.links.lead", { name })}</Muted>
      {made === null ? null : (
        <Section title={t("studio.links.ready", { label: made.label })} footer={t("studio.links.readyText")}>
          <CopyRow title={t("studio.links.copy")} value={made.url} />
          <Separator />
          <Row
            title={t("studio.links.share")}
            tone="accent"
            onPress={() => {
              Share.share({ message: made.url }).catch(() => undefined);
            }}
          />
        </Section>
      )}
      <TextField
        label={t("studio.links.label")}
        hint={t("studio.links.labelHint")}
        value={label}
        onChangeText={setLabel}
        autoCapitalize="words"
        maxLength={80}
      />
      <Section title={t("studio.links.validity")}>
        <ChoiceRows
          value={days}
          onChange={setDays}
          options={VALIDITIES.map((value) => ({
            value,
            label: value === null ? t("studio.links.noLimit") : t("studio.links.days", { count: value }),
          }))}
        />
      </Section>
      <Section>
        <SwitchRow
          title={t("studio.links.remarks")}
          subtitle={t("studio.links.remarksHint")}
          value={remarks}
          onChange={setRemarks}
        />
      </Section>
      <Button
        label={t("studio.links.create")}
        loading={create.isPending}
        disabled={label.trim() === ""}
        onPress={() => create.mutate()}
      />
      <Waiting query={links}>
        <Section title={t("studio.links.list")}>
          {links.data === undefined || links.data.links.length === 0 ? (
            <EmptyRow text={t("studio.links.none")} />
          ) : (
            links.data.links.map((link, index) => (
              <Fragment key={link.id}>
                {index > 0 ? <Separator /> : null}
                <Row
                  title={link.label}
                  subtitle={[
                    link.expired
                      ? t("studio.links.expired")
                      : link.expiresAt === null
                        ? t("studio.links.noLimit")
                        : t("studio.links.until", { date: formatDate(link.expiresAt, language) }),
                    link.lastUsedAt === null
                      ? t("studio.links.neverOpened")
                      : t("studio.links.opened", { when: formatRelative(link.lastUsedAt, language) }),
                    link.remarks ? t("studio.links.written", { count: link.remarkCount }) : null,
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                  right={
                    <Button
                      label={t("studio.links.remove")}
                      variant="danger"
                      compact
                      onPress={async () => {
                        const sure = await confirm(t, {
                          title: t("studio.links.removeTitle", { label: link.label }),
                          body: t("studio.links.removeText"),
                          action: t("studio.links.remove"),
                          destructive: true,
                        });
                        if (sure) {
                          remove.mutate(link);
                        }
                      }}
                    />
                  }
                />
              </Fragment>
            ))
          )}
        </Section>
      </Waiting>
    </Sheet>
  );
}

/** Which member accounts see the project: an administrator's to say. */
export function MembersSheet({ target, onClose }: { target: ServiceRef; onClose: () => void }) {
  const { t } = useI18n();
  const users = useServerQuery(["users"], (api) => api.users());
  const members = useServerQuery(studioKeys.members(target), (api) => api.studio.members(target));
  const [chosen, setChosen] = useState<string[] | null>(null);
  const save = useCall((api, userIds: string[]) => api.studio.setMembers(target, userIds), {
    refresh: [studioKeys.members(target)],
    done: (saved) => t("studio.members.saved", { count: saved.members.length }),
    onDone: onClose,
  });
  const candidates = (users.data?.users ?? [])
    .filter((user) => user.role === "member" && user.active)
    .sort((a, b) => a.email.localeCompare(b.email));
  const values = chosen ?? members.data?.members.map((member) => member.userId) ?? [];
  return (
    <Sheet
      title={t("studio.members.title")}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={chosen === null}
          onPress={() => save.mutate(values)}
        />
      }
    >
      <Muted>{t("studio.members.lead")}</Muted>
      <Waiting query={users.isPending || users.isError ? users : members}>
        <Section title={t("studio.members.who")} footer={t("studio.members.admins")}>
          {candidates.length === 0 ? (
            <EmptyRow text={t("studio.members.none")} />
          ) : (
            <TickRows
              options={candidates.map((user) => ({ value: user.id, label: user.email }))}
              values={values}
              onChange={setChosen}
            />
          )}
        </Section>
      </Waiting>
    </Sheet>
  );
}

/** Takes a project out of the Studio with what the Studio made for it, once its name is typed. */
/** The words that say what goes with the project: not the same in a copied project. */
const REMOVALS = { project: "text", place: "textInPlace", window: "textSite" } as const;

export function RemoveProjectSheet({ app, onClose }: { app: StudioApp; onClose: () => void }) {
  const { t } = useI18n();
  const follow = useFollowAction();
  const name = studioProjectName(app);
  const remove = useCall((api) => api.studio.remove({ project: app.project, service: app.service }, name), {
    refresh: [studioKeys.overview, ["projects"]],
    done: t("studio.remove.done", { name }),
    onDone: (entry) => {
      onClose();
      follow(entry);
    },
  });
  return (
    <ConfirmByName
      title={t("studio.remove.title", { name })}
      text={t(`studio.remove.${REMOVALS[goesWithStudioApp(app)]}`, {
        preview: `${app.project}/${app.service}`,
        project: app.project,
        site: app.site === null ? "" : `${app.site.project}/${app.site.service}`,
      })}
      name={name}
      action={t("studio.remove.action")}
      busy={remove.isPending}
      onConfirm={() => remove.mutate()}
      onClose={onClose}
    />
  );
}

/** Which model reads the next message, and whether what is sent leaves the private network. */
export function ModelLine({
  name,
  isPrivate,
  host,
  fromNext,
  onPress,
}: {
  name: string;
  isPrivate: boolean;
  host: string | null;
  /** It was chosen for a conversation that still works with another one. */
  fromNext: boolean;
  onPress?: () => void;
}) {
  const { t } = useI18n();
  const palette = usePalette();
  return (
    <View style={[styles.model, { borderBottomColor: palette.rule }]}>
      <Text style={[styles.modelText, { color: palette.muted }]} numberOfLines={5}>
        {t("studio.model.is")}
        <Text style={{ color: palette.ink, fontWeight: "600" }}>{name}</Text>
        {` · ${
          isPrivate
            ? t("studio.model.private")
            : t("studio.model.external", { host: host ?? t("studio.model.unknownHost") })
        }`}
        {fromNext ? `\n${t("studio.model.fromNext")}` : null}
      </Text>
      {onPress === undefined ? null : (
        <Button label={t("common.edit")} variant="secondary" compact onPress={onPress} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  waiting: { marginVertical: space.xl },
  model: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modelText: { flex: 1, fontSize: 13 },
});
