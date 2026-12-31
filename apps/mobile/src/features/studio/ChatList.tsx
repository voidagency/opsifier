import type { StudioAppDetail, StudioEvent, StudioModel, StudioVersion } from "@opsifier/contract";
import {
  agentStopOf,
  type ChatItem,
  changedFiles,
  type StudioActionEvent,
  splitMessage,
  toChatItems,
  versionsByAnswer,
} from "@opsifier/contract/studio-conversation";
import { useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useI18n, useT } from "../../i18n/I18nProvider";
import { formatRelative } from "../../lib/format";
import { Button, Muted } from "../../ui/components";
import { copy } from "../../ui/kit/controls";
import { Folded } from "../../ui/kit/fields";
import { Icon } from "../../ui/kit/Icon";
import { MarkdownView } from "../../ui/kit/MarkdownView";
import { Pictures } from "../../ui/kit/Pictures";
import { monoFont, radius, space, usePalette } from "../../ui/theme";
import { ElementTag, FileTag, RemarkQuote, RestoreTag, TextEditTag } from "./chips";
import { adviceOf, type OfferedModel, waysOn } from "./models";
import type { PendingMessage } from "./use-workspace";

/** Further up than this, the person is reading: what comes doesn't move them. */
const READING_FROM = 160;

type Line =
  | { key: string; kind: "message"; item: Exclude<ChatItem, { kind: "work" }>; last: boolean }
  | { key: string; kind: "work"; steps: readonly StudioActionEvent[]; live: boolean }
  | { key: string; kind: "pending"; message: PendingMessage }
  | { key: string; kind: "busy" };

/** The conversation, its last word at the bottom and in sight, followed while the person is there. */
export function ChatList({
  app,
  name,
  events,
  loaded,
  fresh,
  busy,
  waiting,
  pending,
  versions,
  versionsBlocked,
  onViewVersion,
  onRestoreVersion,
  onNewConversation,
  locked,
  models,
  ownModel,
  sending,
  onGoOnWith,
}: {
  app: StudioAppDetail;
  name: string;
  events: readonly StudioEvent[];
  loaded: boolean;
  /** No conversation yet: its first message starts it. */
  fresh: boolean;
  busy: boolean;
  waiting: boolean;
  pending: PendingMessage | null;
  /** The versions the agent saved, the current one first: each shows under the answer that saved it. */
  versions: readonly StudioVersion[];
  versionsBlocked: boolean;
  onViewVersion: (version: StudioVersion) => void;
  onRestoreVersion: (version: StudioVersion) => void;
  onNewConversation: () => void;
  /** Nothing can be sent now: the composer says why and what to do, so a stop offers nothing of its own. */
  locked: boolean;
  /** The models this conversation can go on with. None when it can't change its own. */
  models: readonly OfferedModel[];
  ownModel: StudioModel | null;
  sending: boolean;
  onGoOnWith: (model: OfferedModel) => void;
}) {
  const t = useT();
  const palette = usePalette();
  const list = useRef<FlatList<Line>>(null);
  const [reading, setReading] = useState(false);
  // Groups of steps the person opened or closed; the others follow whether the agent is still on them.
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>({});

  const items = useMemo(() => toChatItems(events), [events]);
  const saved = useMemo(() => versionsByAnswer(items, versions), [items, versions]);
  const lines = useMemo(() => {
    const found: Line[] = items.map((item, index) => {
      const end = index === items.length - 1;
      return item.kind === "work"
        ? { key: `work-${item.id}`, kind: "work", steps: item.steps, live: busy && end }
        : { key: item.event.id, kind: "message", item, last: end && !busy && pending === null };
    });
    if (pending !== null) {
      found.push({ key: "pending", kind: "pending", message: pending });
    }
    if (busy) {
      found.push({ key: "busy", kind: "busy" });
    }
    // The list is drawn from its end: the last line comes first.
    return found.reverse();
  }, [items, busy, pending]);

  if (lines.length === 0) {
    return (
      <ScrollView contentContainerStyle={styles.empty} keyboardShouldPersistTaps="handled">
        {fresh ? (
          <>
            <Text style={[styles.emptyTitle, { color: palette.ink }]}>
              {t("studio.conversation.emptyTitle", { name })}
            </Text>
            <Muted style={styles.center}>{t("studio.conversation.emptyText")}</Muted>
          </>
        ) : loaded ? null : (
          <ActivityIndicator color={palette.muted} />
        )}
      </ScrollView>
    );
  }

  const follow = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const up = event.nativeEvent.contentOffset.y > READING_FROM;
    if (up !== reading) {
      setReading(up);
    }
  };

  return (
    <View style={styles.fill}>
      <FlatList
        ref={list}
        inverted
        data={lines}
        keyExtractor={(line) => line.key}
        contentContainerStyle={styles.list}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        onScroll={follow}
        scrollEventThrottle={64}
        // What comes while someone reads further up doesn't push what they read.
        maintainVisibleContentPosition={{ minIndexForVisible: 1, autoscrollToTopThreshold: READING_FROM }}
        renderItem={({ item: line }) => {
          switch (line.kind) {
            case "busy":
              return (
                <View style={styles.busy}>
                  <ActivityIndicator size="small" color={palette.busy} />
                  <Muted>{t(waiting ? "studio.conversation.waiting" : "studio.conversation.working")}</Muted>
                </View>
              );
            case "pending":
              return <OwnMessage text={line.message.text} images={line.message.images} sending />;
            case "work":
              return (
                <Work
                  steps={line.steps}
                  live={line.live}
                  open={toggled[line.key] ?? line.live}
                  onToggle={() =>
                    setToggled((current) => ({
                      ...current,
                      [line.key]: !(current[line.key] ?? line.live),
                    }))
                  }
                />
              );
            case "message": {
              const { item } = line;
              if (item.kind === "error") {
                return (
                  <Stopped
                    text={item.event.text}
                    last={line.last && !locked}
                    models={models}
                    ownModel={ownModel}
                    sending={sending}
                    onGoOnWith={onGoOnWith}
                    onNewConversation={onNewConversation}
                  />
                );
              }
              if (item.event.role === "user") {
                return <OwnMessage text={item.event.text} images={item.event.images} />;
              }
              const version = saved.get(item.event.id);
              return (
                <View style={styles.answer}>
                  <Pressable
                    accessible={false}
                    onLongPress={() => {
                      copy(item.event.text, t("studio.conversation.copied")).catch(() => undefined);
                    }}
                  >
                    <MarkdownView text={item.event.text} />
                  </Pressable>
                  <Pictures urls={item.event.images} label={t("studio.composer.image")} />
                  {version === undefined ? null : (
                    <SavedVersion
                      version={version}
                      current={version.sha === versions[0]?.sha}
                      shown={version.sha === app.viewing?.sha}
                      blocked={versionsBlocked}
                      onView={() => onViewVersion(version)}
                      onRestore={() => onRestoreVersion(version)}
                    />
                  )}
                </View>
              );
            }
          }
        }}
      />
      {reading ? (
        <Pressable
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
          accessibilityRole="button"
          accessibilityLabel={t("studio.conversation.latest")}
          style={[styles.latest, { backgroundColor: palette.raised, borderColor: palette.rule }]}
        >
          <Icon name="arrow-down" size={18} color={palette.ink} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** What the person wrote, on the right, with what it carries as tags. */
function OwnMessage({
  text,
  images,
  sending = false,
}: {
  text: string;
  images: readonly string[];
  sending?: boolean;
}) {
  const t = useT();
  const palette = usePalette();
  const parts = useMemo(() => splitMessage(text), [text]);
  return (
    <View
      style={[styles.own, { backgroundColor: palette.wash, opacity: sending ? 0.7 : 1 }]}
      accessibilityLabel={`${t("studio.conversation.you")}: ${parts.text}`}
    >
      {parts.remarks.map((tag) => (
        <RemarkQuote key={`remark-${tag.number}`} tag={tag} />
      ))}
      {parts.elements.map((label) => (
        <ElementTag key={`element-${label}`} label={label} />
      ))}
      {parts.edits.map((edit) => (
        <TextEditTag key={`edit-${edit.before}-${edit.after}`} before={edit.before} after={edit.after} />
      ))}
      {parts.files.map((name) => (
        <FileTag key={`file-${name}`} name={name} />
      ))}
      {parts.restores.map((subject) => (
        <RestoreTag key={`restore-${subject}`} subject={subject} />
      ))}
      {parts.text === "" ? null : (
        <Text style={[styles.words, { color: palette.ink }]} selectable>
          {parts.text}
        </Text>
      )}
      <Pictures urls={images} label={t("studio.composer.image")} />
      {sending ? <Muted style={styles.small}>{t("studio.conversation.sending")}</Muted> : null}
    </View>
  );
}

/** An error the agent stopped on. When another model is the cure, or a new conversation, it offers it. */
function Stopped({
  text,
  last,
  models,
  ownModel,
  sending,
  onGoOnWith,
  onNewConversation,
}: {
  text: string;
  /** The conversation's last word, and it takes messages: a stop it ends on offers a way to go on. */
  last: boolean;
  models: readonly OfferedModel[];
  ownModel: StudioModel | null;
  sending: boolean;
  onGoOnWith: (model: OfferedModel) => void;
  onNewConversation: () => void;
}) {
  const t = useT();
  const palette = usePalette();
  const stop = agentStopOf(text);
  if (stop === null) {
    return (
      <Text style={[styles.small, { color: palette.bad }]} selectable>
        {t("studio.conversation.error", { message: text })}
      </Text>
    );
  }
  // A conversation too long for its model is too long for the next one.
  const ways = last && stop !== "context" ? waysOn(models, ownModel) : [];
  return (
    <View style={[styles.stopped, { borderColor: palette.bad }]}>
      <Text style={[styles.strong, { color: palette.bad }]}>
        {t(`studio.conversation.stopped.${stop}.title`)}
      </Text>
      <Muted>{t(`studio.conversation.stopped.${stop}.text`)}</Muted>
      {last && stop === "model" ? (
        <Muted>{t(`studio.conversation.stopped.model.${adviceOf(ways)}`)}</Muted>
      ) : null}
      {ways.map(({ model, again }) => (
        <Button
          key={model.profile}
          label={t(
            again ? "studio.conversation.stopped.tryAgainWith" : "studio.conversation.stopped.goOnWith",
            { model: model.label },
          )}
          variant="secondary"
          disabled={sending}
          onPress={() => onGoOnWith(model)}
        />
      ))}
      {last && (stop !== "model" || ways.length === 0) ? (
        <Button label={t("studio.conversation.new")} variant="secondary" onPress={onNewConversation} />
      ) : null}
      <Folded title={t("studio.conversation.stopped.detail")}>
        <Text style={[styles.mono, { color: palette.muted }]} selectable>
          {text}
        </Text>
      </Folded>
    </View>
  );
}

/**
 * A stretch of the agent's work: what it said as it went, and one line for each step. It stays open
 * while the agent is on it, and folds into one line once the agent has answered.
 */
function Work({
  steps,
  live,
  open,
  onToggle,
}: {
  steps: readonly StudioActionEvent[];
  live: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const palette = usePalette();
  const files = changedFiles(steps).length;
  const count = t("studio.steps.count", { count: steps.length });
  const label = files === 0 ? count : `${count} · ${t("studio.steps.files", { count: files })}`;
  return (
    <View style={styles.work}>
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        hitSlop={6}
        style={styles.workHead}
      >
        <Icon name={open ? "chevron-down" : "chevron-forward"} size={15} color={palette.muted} />
        <Muted style={styles.small}>{label}</Muted>
        {live ? <ActivityIndicator size="small" color={palette.busy} /> : null}
      </Pressable>
      {open ? (
        <View style={[styles.steps, { borderLeftColor: palette.rule }]}>
          {steps.map((step) => (
            <Step key={step.id} step={step} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function Step({ step }: { step: StudioActionEvent }) {
  const t = useT();
  const palette = usePalette();
  return (
    <View style={styles.step}>
      {step.thought === null ? null : <MarkdownView text={step.thought} />}
      <Text style={[styles.small, { color: palette.muted }]} numberOfLines={3}>
        {step.described ? step.summary : t(`studio.steps.${step.verb}`)}
        {step.detail === null ? null : (
          <Text style={{ fontFamily: monoFont, fontSize: 12 }}>{`  ${step.detail}`}</Text>
        )}
      </Text>
      {step.tasks === null || step.tasks.length === 0 ? null : (
        <View style={[styles.tasks, { borderColor: palette.rule }]}>
          {step.tasks.map((task) => (
            <View
              key={task.title}
              style={styles.task}
              accessible
              accessibilityLabel={`${task.title}, ${t(`studio.steps.${task.status}`)}`}
            >
              <Icon
                name={
                  task.status === "done"
                    ? "checkmark-circle"
                    : task.status === "in_progress"
                      ? "contrast-outline"
                      : "ellipse-outline"
                }
                size={16}
                color={task.status === "done" ? palette.ok : palette.muted}
              />
              <Text
                style={[
                  styles.small,
                  styles.taskText,
                  { color: task.status === "done" ? palette.muted : palette.ink },
                  task.status === "done" && styles.struck,
                ]}
              >
                {task.title}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

/** The version an answer saved: an earlier one can be looked at, or brought back as a new one. */
function SavedVersion({
  version,
  current,
  shown,
  blocked,
  onView,
  onRestore,
}: {
  version: StudioVersion;
  current: boolean;
  shown: boolean;
  blocked: boolean;
  onView: () => void;
  onRestore: () => void;
}) {
  const { t, language } = useI18n();
  const palette = usePalette();
  return (
    <View
      style={[
        styles.version,
        { backgroundColor: palette.raised, borderColor: shown ? palette.accent : palette.rule },
      ]}
    >
      <View style={styles.versionHead}>
        <Icon name="git-commit-outline" size={18} color={palette.muted} />
        <View style={styles.versionText}>
          <Text style={[styles.strong, { color: palette.ink }]} numberOfLines={2}>
            {version.subject === "" ? t("studio.versions.untitled") : version.subject}
          </Text>
          <Muted style={styles.small}>
            {[
              formatRelative(version.at, language),
              current ? t("studio.versions.current") : null,
              shown ? t("studio.versions.shown") : null,
            ]
              .filter((part) => part !== null)
              .join(" · ")}
          </Muted>
        </View>
      </View>
      {current ? null : (
        <View style={styles.versionActions}>
          {shown ? null : (
            <View style={styles.fill}>
              <Button
                label={t("studio.versions.view")}
                variant="secondary"
                compact
                disabled={blocked}
                onPress={onView}
              />
            </View>
          )}
          <View style={styles.fill}>
            <Button
              label={t("studio.versions.restore")}
              variant="secondary"
              compact
              disabled={blocked}
              onPress={onRestore}
            />
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  list: { paddingHorizontal: space.lg, paddingVertical: space.lg, gap: space.lg },
  empty: { flexGrow: 1, justifyContent: "center", padding: space.xl, gap: space.md },
  emptyTitle: { fontSize: 20, fontWeight: "700", textAlign: "center" },
  center: { textAlign: "center" },
  busy: { flexDirection: "row", alignItems: "center", gap: space.sm },
  own: {
    alignSelf: "flex-end",
    maxWidth: "88%",
    borderRadius: radius,
    padding: space.md,
    gap: space.sm,
    alignItems: "flex-start",
  },
  words: { fontSize: 16, lineHeight: 22 },
  answer: { gap: space.md },
  small: { fontSize: 13, lineHeight: 18 },
  strong: { fontSize: 15, fontWeight: "600" },
  mono: { fontFamily: monoFont, fontSize: 12 },
  stopped: { borderWidth: 1, borderRadius: radius, padding: space.md, gap: space.sm },
  work: { gap: space.sm },
  workHead: { flexDirection: "row", alignItems: "center", gap: 6 },
  steps: { marginLeft: 7, borderLeftWidth: 1, paddingLeft: space.md, gap: space.md },
  step: { gap: space.xs },
  tasks: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: space.sm, gap: 4 },
  task: { flexDirection: "row", gap: 6 },
  taskText: { flex: 1 },
  struck: { textDecorationLine: "line-through" },
  version: { borderWidth: 1, borderRadius: radius, padding: space.md, gap: space.md },
  versionHead: { flexDirection: "row", gap: space.sm },
  versionText: { flex: 1, gap: 2 },
  versionActions: { flexDirection: "row", gap: space.sm },
  latest: {
    position: "absolute",
    bottom: space.md,
    alignSelf: "center",
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});
