import { type ServiceRef, studioProjectName } from "@opsifier/client";
import type { StudioAppDetail, StudioRemark } from "@opsifier/contract";
import { type SelectedElement, type TextEdit, withTextEdit } from "@opsifier/contract/studio-conversation";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useCall, useRefresh, useServerQuery } from "../../state/use-server-query";
import { ErrorView, Loading, Muted, Screen } from "../../ui/components";
import { describeError } from "../../ui/describe-error";
import { AboveKeyboard } from "../../ui/kit/AboveKeyboard";
import { Chip, IconButton, Segmented } from "../../ui/kit/controls";
import { confirm, showMenu } from "../../ui/kit/menu";
import { routes, useScreenFocused } from "../../ui/navigation";
import { space, usePalette } from "../../ui/theme";
import { ChatList } from "./ChatList";
import { Composer, type ComposerLock } from "./Composer";
import {
  changesModel,
  checksProvider,
  isSameModel,
  type OfferedModel,
  offeredModels,
  startingModel,
} from "./models";
import { PreviewPane, type RemarkFocus } from "./PreviewPane";
import { studioKeys, useIsAdmin } from "./queries";
import { RemarksPane, useRemarkScreenshot } from "./RemarksPane";
import {
  ConversationsSheet,
  LinksSheet,
  MembersSheet,
  ModelLine,
  RemoveProjectSheet,
  VersionsSheet,
} from "./sheets";
import { useConversation } from "./use-conversation";
import { useSend, useStudioProject, useVersionShown, wordsAlone } from "./use-workspace";

type Pane = "chat" | "preview" | "remarks";
type OpenSheet = "conversations" | "versions" | "links" | "members" | "remove";
const STARTERS = ["design", "mobile", "texts"] as const;

/** One project of the Studio: the conversation with its agent, its live preview, and its remarks. */
export default function WorkspaceScreen() {
  const params = useLocalSearchParams<{ project: string; service: string }>();
  const project = String(params.project);
  const service = String(params.service);
  const target = useMemo(() => ({ project, service }), [project, service]);
  const studio = useStudioProject(target);
  if (studio.query.isPending) {
    return <Loading />;
  }
  if (studio.app === undefined) {
    return (
      <Screen>
        <ErrorView error={studio.query.error} onRetry={() => studio.query.refetch()} />
      </Screen>
    );
  }
  return <Workspace key={`${project}/${service}`} target={target} app={studio.app} studio={studio} />;
}

function Workspace({
  target,
  app,
  studio,
}: {
  target: ServiceRef;
  app: StudioAppDetail;
  studio: ReturnType<typeof useStudioProject>;
}) {
  const { server } = useServer();
  const { t } = useI18n();
  const router = useRouter();
  const palette = usePalette();
  const refresh = useRefresh();
  const focused = useScreenFocused();
  const admin = useIsAdmin();
  const name = studioProjectName(app);
  const [pane, setPane] = useState<Pane>("chat");
  const [sheet, setSheet] = useState<OpenSheet | null>(null);
  // The last conversation when the project opens, then the one chosen; null for one to begin.
  const [conversationId, setConversationId] = useState<string | null>(app.conversations[0]?.id ?? null);
  // A choice is for the conversation it was made in: another one goes on with its own model.
  const [choice, setChoice] = useState<{ conversationId: string | null; profile: string } | null>(null);

  // What was chosen on the preview goes with the next message.
  const [element, setElement] = useState<SelectedElement | null>(null);
  const [edits, setEdits] = useState<readonly TextEdit[]>([]);
  const [handed, setHanded] = useState<StudioRemark | null>(null);
  const handedScreenshot = useRemarkScreenshot(target, handed);

  const [pinsOn, setPinsOn] = useState(false);
  const [selectedRemark, setSelectedRemark] = useState<string | null>(null);
  const [focus, setFocus] = useState<RemarkFocus | null>(null);

  const conversation = useConversation(target, conversationId, focused);
  const busy = conversation.status === "running" || conversation.status === "waiting";
  const readOnly = app.conversations.find((one) => one.id === conversationId)?.readOnly === true;
  const version = useVersionShown(target);
  const models = useServerQuery(studioKeys.models, (api) => api.studio.models());
  const panel = useServerQuery(studioKeys.panel, (api) => api.systemInfo(), { staleTime: 60_000 });
  const offered = offeredModels(t, models.data?.models ?? []);
  const picked =
    choice?.conversationId === conversationId
      ? offered.find(({ profile }) => profile === choice.profile)
      : undefined;
  // The agent finishes what it is at with the model it started it with, whatever is sent to it meanwhile.
  const chosen = busy ? null : (picked ?? null);
  const shownModel = chosen ?? (conversationId === null ? startingModel(models.data) : conversation.model);
  const takesAnother =
    !readOnly &&
    (conversationId === null || (conversation.model !== null && changesModel(panel.data?.version)));
  // Once the conversation works with it, there is nothing more to ask for. Not as soon as the message is sent: the
  // line would name the one before for a moment.
  const isItsOwn = picked !== undefined && isSameModel(picked, conversation.model);
  useEffect(() => {
    if (isItsOwn) {
      setChoice(null);
    }
  }, [isItsOwn]);

  const sending = useSend({
    target,
    app,
    conversationId,
    readOnly,
    conversation,
    chosen,
    onChoice: (model) => setChoice(model === null ? null : { conversationId, profile: model.profile }),
    isChecked: async () => checksProvider((panel.data ?? (await panel.refetch()).data)?.version),
    readModels: async (again) => {
      if (!again && models.data !== undefined) {
        return models.data;
      }
      // What it says of a read that fails is what the one before found.
      const read = await models.refetch();
      return read.isError ? undefined : read.data;
    },
    onStarted: setConversationId,
  });

  const versions = useServerQuery(studioKeys.versions(target), (api) => api.studio.versions(target), {
    enabled: conversationId !== null,
    refetchInterval: focused ? 30_000 : false,
  });
  // The versions the agent saved are read again once it has answered.
  const wasBusy = useRef(busy);
  // And what it changed is then to be seen on the preview.
  const [answers, setAnswers] = useState(0);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      refresh(studioKeys.versions(target)).catch(() => undefined);
      setAnswers((count) => count + 1);
    }
    wasBusy.current = busy;
  }, [busy, refresh, target]);
  // Someone else showed an earlier version, or went back: the screen follows, as the list says.
  const listed = versions.data === undefined ? undefined : (versions.data.viewing?.sha ?? null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per change the list tells
  useEffect(() => {
    if (listed !== undefined && listed !== (app.viewing?.sha ?? null)) {
      refresh(studioKeys.app(target)).catch(() => undefined);
    }
  }, [listed]);

  const remarks = useServerQuery(studioKeys.remarks(target), (api) => api.studio.remarks(target), {
    refetchInterval: focused ? 20_000 : false,
  });
  const allRemarks = remarks.data?.remarks ?? NONE;
  const pinned = useMemo(
    () => allRemarks.filter((remark) => remark.status !== "done" || remark.id === selectedRemark),
    [allRemarks, selectedRemark],
  );

  const show = (next: Pane) => {
    setPane(next);
    // Opening the remarks pins them on the preview.
    if (next === "remarks") {
      setPinsOn(true);
    }
  };
  const onSelected = useCallback((chosen: SelectedElement) => {
    setElement(chosen);
    // The element pointed at is the start of a message.
    setPane("chat");
  }, []);
  const onTextEdited = useCallback(
    (edit: TextEdit) => setEdits((current) => withTextEdit(current, edit)),
    [],
  );
  const forget = () => {
    setElement(null);
    setHanded(null);
    setEdits([]);
  };

  const pause = useCall((api) => api.studio.pause(target), {
    refresh: [studioKeys.app(target), studioKeys.overview],
    done: t("studio.pause.done", { name }),
  });

  const menu = () =>
    showMenu(t, [
      {
        label: t("studio.conversation.new"),
        icon: "add-outline",
        onPress: () => {
          setConversationId(null);
          setPane("chat");
        },
      },
      {
        label: t("studio.conversation.all"),
        icon: "chatbubbles-outline",
        onPress: () => setSheet("conversations"),
      },
      { label: t("studio.versions.title"), icon: "time-outline", onPress: () => setSheet("versions") },
      { label: t("studio.links.title"), icon: "link-outline", onPress: () => setSheet("links") },
      admin
        ? { label: t("studio.members.title"), icon: "people-outline", onPress: () => setSheet("members") }
        : null,
      {
        label: t("studio.service"),
        icon: "cube-outline",
        onPress: () => router.push(routes.service(server.id, target.project, target.service)),
      },
      admin && app.paused === null
        ? {
            label: t("studio.pause.action"),
            icon: "pause-outline",
            onPress: async () => {
              const sure = await confirm(t, {
                title: t("studio.pause.title", { name }),
                body: t("studio.pause.text"),
                action: t("studio.pause.action"),
              });
              if (sure) {
                pause.mutate();
              }
            },
          }
        : null,
      admin
        ? {
            label: t("studio.remove.action"),
            icon: "trash-outline",
            destructive: true,
            onPress: () => setSheet("remove"),
          }
        : null,
    ]);

  const resume = () => {
    studio.resume().catch(() => undefined);
  };
  const showCurrent = () => {
    version.current().catch(() => undefined);
  };
  const lock: ComposerLock | null = readOnly
    ? {
        text: t("studio.conversation.readOnly"),
        action: t("studio.conversation.new"),
        onAction: () => setConversationId(null),
        busy: false,
      }
    : app.paused !== null
      ? {
          text: t("studio.pause.locked"),
          action: t("studio.pause.resume"),
          onAction: resume,
          busy: studio.resuming,
        }
      : app.viewing !== null
        ? {
            text: t("studio.versions.locked"),
            action: t("studio.versions.back"),
            onAction: showCurrent,
            busy: version.busy,
          }
        : null;

  // The agent's suggestions follow its last word, while it waits for the next request.
  const lastWord = conversation.events.findLast((event) => event.kind === "message");
  const suggestions =
    lock !== null || sending.pending !== null
      ? NO_WORDS
      : conversationId === null
        ? STARTERS.map((key) => t(`studio.suggestions.${key}`))
        : !busy && lastWord?.kind === "message" && lastWord.role === "agent"
          ? lastWord.suggestions
          : NO_WORDS;

  const versionsBlocked = app.paused !== null || busy || sending.sending || version.busy;
  const current = app.conversations.find((one) => one.id === conversationId);
  const line = sending.agentStarting
    ? t("studio.conversation.agentStarting")
    : conversation.error !== null
      ? describeError(conversation.error, t)
      : // Not while it wakes: opening the project or a message is already starting it.
        conversation.asleep && app.agentStatus !== "starting"
        ? t(
            conversation.events.length === 0
              ? "studio.conversation.asleepEmpty"
              : "studio.conversation.asleep",
          )
        : null;

  return (
    <View style={[styles.fill, { backgroundColor: palette.bg }]}>
      <Stack.Screen
        options={{
          title: name,
          headerRight: () => (
            <IconButton icon="ellipsis-horizontal" label={t("common.more")} onPress={menu} />
          ),
        }}
      />
      <AboveKeyboard>
        <View style={styles.panes}>
          <Segmented
            label={t("studio.panes.label")}
            value={pane}
            onChange={show}
            options={[
              { value: "chat", label: t("studio.panes.chat") },
              { value: "preview", label: t("studio.panes.preview") },
              {
                value: "remarks",
                label: t("studio.panes.remarks"),
                badge: allRemarks.filter((remark) => remark.status === "new").length,
              },
            ]}
          />
        </View>
        <View style={styles.fill}>
          {/* Put away rather than taken off, so that what is being typed waits for the person to come back. */}
          <View style={pane === "chat" ? styles.fill : styles.folded}>
            <Pressable
              onPress={() => setSheet("conversations")}
              accessibilityRole="button"
              style={[styles.title, { borderBottomColor: palette.rule }]}
            >
              <Text style={[styles.titleText, { color: palette.ink }]} numberOfLines={1}>
                {conversationId === null
                  ? t("studio.conversation.new")
                  : (conversation.title ?? current?.title ?? t("studio.untitled"))}
              </Text>
              <Muted style={styles.small}>{t("studio.conversation.all")}</Muted>
            </Pressable>
            {shownModel === null ? null : (
              <ModelLine
                name={shownModel.name}
                isPrivate={shownModel.private}
                host={shownModel.host}
                fromNext={conversationId !== null && !isSameModel(shownModel, conversation.model)}
                onPress={
                  takesAnother && lock === null && !busy && offered.length > 1
                    ? () =>
                        showMenu(
                          t,
                          offered.map(({ label, profile }) => ({
                            label,
                            onPress: () => setChoice({ conversationId, profile }),
                          })),
                          t("studio.model.label"),
                        )
                    : undefined
                }
              />
            )}
            <ChatList
              key={conversationId ?? "new"}
              app={app}
              name={name}
              events={conversation.events}
              loaded={conversation.loaded}
              fresh={conversationId === null}
              busy={busy}
              waiting={conversation.status === "waiting"}
              pending={sending.pending?.conversationId === conversationId ? sending.pending : null}
              // What a conversation from the shared agent server saved is not in this project's copy.
              versions={readOnly ? NO_VERSIONS : (versions.data?.versions ?? NO_VERSIONS)}
              versionsBlocked={versionsBlocked}
              onViewVersion={async (saved) => {
                if (await version.view(saved)) {
                  setPane("preview");
                }
              }}
              onRestoreVersion={(saved) => {
                sending.restore(saved).catch(() => undefined);
              }}
              onNewConversation={() => setConversationId(null)}
              locked={lock !== null}
              models={takesAnother ? offered : NO_MODELS}
              ownModel={conversation.model}
              sending={sending.sending}
              onGoOnWith={(model) => {
                sending.send(wordsAlone(t("studio.conversation.stopped.goOn")), model).catch(() => undefined);
              }}
            />
            {line === null ? null : (
              <Text
                style={[styles.line, { color: conversation.error === null ? palette.muted : palette.bad }]}
                accessibilityLiveRegion="polite"
              >
                {line}
              </Text>
            )}
            {suggestions.length === 0 ? null : (
              <ScrollView
                horizontal
                style={styles.suggestions}
                contentContainerStyle={styles.suggestionsBody}
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
              >
                {suggestions.map((suggestion) => (
                  <Chip
                    key={suggestion}
                    icon="sparkles-outline"
                    label={suggestion}
                    onPress={async () => {
                      const sent = await sending.send({
                        ...wordsAlone(suggestion),
                        element,
                        edits,
                        remark: handed,
                      });
                      if (sent) {
                        forget();
                      }
                    }}
                  />
                ))}
              </ScrollView>
            )}
            <Composer
              fresh={conversationId === null}
              sending={sending.sending}
              busy={busy}
              stopping={sending.stopping}
              element={element}
              onClearElement={() => setElement(null)}
              edits={edits}
              onRemoveEdit={(index) => setEdits((all) => all.filter((_, at) => at !== index))}
              remark={handed}
              screenshot={handed?.screenshot === true ? (handedScreenshot.data ?? null) : null}
              onClearRemark={() => setHanded(null)}
              lock={lock}
              onSend={async (draft) => {
                const sent = await sending.send(draft);
                if (sent) {
                  forget();
                }
                return sent;
              }}
              onStop={() => {
                sending.stop().catch(() => undefined);
              }}
            />
          </View>
          {/* Out of sight at its own size: the page keeps where it was, and the preview its sign-in. */}
          <View
            style={pane === "preview" ? styles.fill : styles.away}
            pointerEvents={pane === "preview" ? "auto" : "none"}
            accessibilityElementsHidden={pane !== "preview"}
            importantForAccessibility={pane === "preview" ? "auto" : "no-hide-descendants"}
          >
            <PreviewPane
              target={target}
              app={app}
              visible={pane === "preview" && focused}
              starting={studio.starting}
              onStart={() => {
                studio.start().catch(() => undefined);
              }}
              answers={answers}
              resuming={studio.resuming}
              onResume={resume}
              onSelected={onSelected}
              onTextEdited={onTextEdited}
              remarks={pinned}
              pinsOn={pinsOn}
              onTogglePins={() => setPinsOn((on) => !on)}
              focus={focus}
              onRemarkTouched={(id) => {
                setSelectedRemark(id);
                show("remarks");
              }}
              versionBusy={version.busy}
              onShowCurrent={showCurrent}
              onRestoreShown={() => {
                if (app.viewing !== null) {
                  setPane("chat");
                  sending.restore(app.viewing).catch(() => undefined);
                }
              }}
              onShare={() => setSheet("links")}
            />
          </View>
          <View style={pane === "remarks" ? styles.fill : styles.folded}>
            <RemarksPane
              target={target}
              app={app}
              remarks={allRemarks}
              loading={remarks.isPending}
              error={remarks.error}
              onRetry={() => remarks.refetch()}
              selected={selectedRemark}
              onShow={(remark) => {
                setSelectedRemark(remark.id);
                setPinsOn(true);
                setFocus((before) => ({ id: remark.id, nonce: (before?.nonce ?? 0) + 1 }));
                setPane("preview");
              }}
              onHand={(remark) => {
                setHanded(remark);
                setPane("chat");
              }}
              onOpenLinks={() => setSheet("links")}
            />
          </View>
        </View>
      </AboveKeyboard>
      {sheet === "conversations" ? (
        <ConversationsSheet
          app={app}
          selected={conversationId}
          onSelect={(id) => {
            setConversationId(id);
            setPane("chat");
          }}
          onClose={() => setSheet(null)}
        />
      ) : null}
      {sheet === "versions" ? (
        <VersionsSheet
          target={target}
          app={app}
          blocked={versionsBlocked}
          onView={async (saved) => {
            if (await version.view(saved)) {
              setPane("preview");
            }
          }}
          onRestore={(saved) => {
            setPane("chat");
            sending.restore(saved).catch(() => undefined);
          }}
          onCurrent={showCurrent}
          onClose={() => setSheet(null)}
        />
      ) : null}
      {sheet === "links" ? <LinksSheet target={target} name={name} onClose={() => setSheet(null)} /> : null}
      {sheet === "members" ? <MembersSheet target={target} onClose={() => setSheet(null)} /> : null}
      {sheet === "remove" ? <RemoveProjectSheet app={app} onClose={() => setSheet(null)} /> : null}
    </View>
  );
}

// The same empty lists each time: what depends on them isn't worked out again for nothing.
const NONE: readonly StudioRemark[] = [];
const NO_WORDS: readonly string[] = [];
const NO_VERSIONS: readonly never[] = [];
const NO_MODELS: readonly OfferedModel[] = [];

const styles = StyleSheet.create({
  fill: { flex: 1 },
  folded: { display: "none" },
  away: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, opacity: 0, zIndex: -1 },
  panes: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  title: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.lg,
    minHeight: 40,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  titleText: { flex: 1, fontSize: 15, fontWeight: "600" },
  small: { fontSize: 13 },
  line: { fontSize: 13, lineHeight: 18, paddingHorizontal: space.lg, paddingVertical: space.sm },
  suggestions: { flexGrow: 0 },
  suggestionsBody: { gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm },
});
