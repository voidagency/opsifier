import type { ServiceRef } from "@opsifier/client";
import type { StudioAppDetail, StudioAttachment, StudioRemark, StudioVersion } from "@opsifier/contract";
import {
  composeMessage,
  restoreBlock,
  type SelectedElement,
  type TextEdit,
  userMessageCount,
} from "@opsifier/contract/studio-conversation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatDate } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useRefresh, useServerQuery } from "../../state/use-server-query";
import { describeError } from "../../ui/describe-error";
import { showToast } from "../../ui/kit/toast";
import { useScreenFocused } from "../../ui/navigation";
import { LeftScreen, whenAgentReady } from "./agent-ready";
import { type PhoneFile, readBytes } from "./attachments";
import {
  assertStillAgreed,
  type Destination,
  findReader,
  type OfferedModel,
  PROVIDER_CHANGED,
} from "./models";
import { agreesToProvider } from "./provider";
import { studioKeys } from "./queries";
import type { useConversation } from "./use-conversation";

const STARTING_REFRESH_MS = 2_000;
const QUIET_REFRESH_MS = 15_000;
/** A start nothing came of within this is over: the first one installs a project's dependencies. */
const START_DEADLINE_MS = 10 * 60_000;

/** True until the screen is left: what waits for the agent server stops then. */
export function useAlive(): () => boolean {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return useCallback(() => alive.current, []);
}

/** The project as it is now, and the start of its preview, followed until it runs or gives up. */
export function useStudioProject(target: ServiceRef) {
  const { api } = useServer();
  const { t } = useI18n();
  const refresh = useRefresh();
  const focused = useScreenFocused();
  const [starting, setStarting] = useState(false);
  const query = useServerQuery(studioKeys.app(target), (panel) => panel.studio.app(target), {
    refetchInterval: (data) =>
      focused
        ? starting || data?.previewStatus === "starting"
          ? STARTING_REFRESH_MS
          : QUIET_REFRESH_MS
        : false,
  });
  const app = query.data;
  const status = app?.previewStatus;

  // A start ends once the preview runs, or once its start or first build is over without it running.
  const sawStarting = useRef(false);
  useEffect(() => {
    if (!starting) {
      sawStarting.current = false;
    } else if (status === "running") {
      setStarting(false);
    } else if (status === "starting") {
      sawStarting.current = true;
    } else if (
      status === "failing" ||
      (sawStarting.current && (status === "undeployed" || status === "stopped"))
    ) {
      setStarting(false);
    }
  }, [starting, status]);
  useEffect(() => {
    if (!starting) {
      return;
    }
    const deadline = setTimeout(() => setStarting(false), START_DEADLINE_MS);
    return () => clearTimeout(deadline);
  }, [starting]);

  const start = useCallback(async () => {
    setStarting(true);
    try {
      const answer = await api.studio.startPreview(target);
      // Nothing was started, and nothing runs: there is nothing to wait for.
      if (!answer.started && status !== "running") {
        setStarting(false);
      }
    } catch (error) {
      setStarting(false);
      showToast(describeError(error, t), "bad");
    }
  }, [api, target, status, t]);

  // Opening a project starts its preview, once per visit: whoever opens it may have no other way to.
  const paused = app?.paused ?? null;
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStarted.current && paused === null && (status === "stopped" || status === "undeployed")) {
      autoStarted.current = true;
      start().catch(() => undefined);
    }
  }, [status, paused, start]);

  const [resuming, setResuming] = useState(false);
  const resume = useCallback(async () => {
    setResuming(true);
    try {
      await api.studio.resume(target);
      setStarting(true);
    } catch (error) {
      showToast(describeError(error, t), "bad");
    } finally {
      await refresh(studioKeys.app(target), studioKeys.overview);
      setResuming(false);
    }
  }, [api, target, refresh, t]);

  return { query, app, starting, start, resume, resuming };
}

/** Shows an earlier version in the preview, or the current one again. */
export function useVersionShown(target: ServiceRef) {
  const { api } = useServer();
  const { t } = useI18n();
  const refresh = useRefresh();
  const alive = useAlive();
  const [busy, setBusy] = useState(false);
  const change = useCallback(
    async (request: () => Promise<unknown>): Promise<boolean> => {
      setBusy(true);
      try {
        await whenAgentReady(request, { alive });
        return true;
      } catch (error) {
        if (!(error instanceof LeftScreen)) {
          showToast(describeError(error, t), "bad");
        }
        return false;
      } finally {
        // Done or not, the folder is read again: it says which version it shows.
        await refresh(studioKeys.app(target), studioKeys.versions(target));
        setBusy(false);
      }
    },
    [alive, refresh, target, t],
  );
  return {
    busy,
    view: useCallback(
      (version: StudioVersion) => change(() => api.studio.viewVersion(target, version.sha)),
      [api, change, target],
    ),
    current: useCallback(() => change(() => api.studio.currentVersion(target)), [api, change, target]),
  };
}

/** A message on its way: it shows at the end of the conversation until the conversation has it. */
export interface PendingMessage {
  conversationId: string | null;
  text: string;
  images: string[];
  sentBefore: number;
}

export interface MessageDraft {
  text: string;
  images: readonly string[];
  files: readonly PhoneFile[];
  /** What was chosen on the preview, which goes with the words. */
  element: SelectedElement | null;
  edits: readonly TextEdit[];
  remark: StudioRemark | null;
  /** The remark's screenshot, when it is among the images. */
  screenshot: string | null;
}

export const wordsAlone = (text: string): MessageDraft => ({
  text,
  images: [],
  files: [],
  element: null,
  edits: [],
  remark: null,
  screenshot: null,
});

/** Sends messages to the agent: to a conversation, or to a new one, waking its server when it sleeps. */
export function useSend({
  target,
  app,
  conversationId,
  readOnly,
  conversation,
  chosen,
  onChoice,
  isChecked,
  readModels,
  onStarted,
}: {
  target: ServiceRef;
  app: StudioAppDetail;
  conversationId: string | null;
  /** The conversation shown takes no message: one of its own starts another. */
  readOnly: boolean;
  conversation: ReturnType<typeof useConversation>;
  /** The model the person chose, for a conversation that would not work with it by itself. */
  chosen: OfferedModel | null;
  /** Their choice, once they agreed to who reads the conversation with it. Null when they did not. */
  onChoice: (model: OfferedModel | null) => void;
  /** Whether the panel holds back a message that another provider would read than the person was told of. */
  isChecked: () => Promise<boolean>;
  readModels: Destination["readModels"];
  onStarted: (id: string) => void;
}) {
  const { api, server } = useServer();
  const { t, language } = useI18n();
  const refresh = useRefresh();
  const alive = useAlive();
  const [sending, setSending] = useState(false);
  const [agentStarting, setAgentStarting] = useState(false);
  const [pending, setPending] = useState<PendingMessage | null>(null);
  const [stopping, setStopping] = useState(false);
  // The files already kept in the project's folder, by the file chosen: a message sent again reuses them.
  const kept = useRef(new Map<string, StudioAttachment>());

  // The message being sent goes once the conversation shows it.
  useEffect(() => {
    if (
      pending !== null &&
      conversationId !== null &&
      pending.conversationId === conversationId &&
      userMessageCount(conversation.events) > pending.sentBefore
    ) {
      setPending(null);
    }
  }, [pending, conversationId, conversation.events]);

  const waiting = { onWaiting: setAgentStarting, alive };

  /** The remark is with the agent now, in this conversation: its writer sees that it is in progress. */
  const handOver = async (remark: StudioRemark, id: string) => {
    try {
      await api.studio.updateRemark(target, remark.id, { status: "in_progress", conversationId: id });
      await refresh(studioKeys.remarks(target));
    } catch (error) {
      showToast(describeError(error, t), "bad");
    }
  };

  /** Resolves true once the message is sent, when what was typed can go. */
  const send = async (draft: MessageDraft, model = chosen): Promise<boolean> => {
    if (sending) {
      return false;
    }
    const into = readOnly ? null : conversationId;
    setSending(true);
    try {
      const destination: Destination = {
        chosen: model,
        conversation: into === null ? null : conversation,
        checked: await isChecked(),
        readModels,
        readModel: conversation.readModel,
      };
      const { reader, asked } = await findReader(destination);
      if (!(await agreesToProvider(t, server.id, reader))) {
        // The one they had chosen is let go of: it would only be asked again with every message.
        if (model !== null && model.profile === chosen?.profile) {
          onChoice(null);
        }
        return false;
      }
      if (model !== null) {
        onChoice(model);
      }
      // The files go first, into the project's folder: the message then says where they are.
      const attached: StudioAttachment[] = [];
      for (const file of draft.files) {
        let attachment = kept.current.get(file.uri);
        if (attachment === undefined) {
          try {
            const bytes = await readBytes(file);
            attachment = await whenAgentReady(
              () => api.studio.attach(target, { name: file.name, bytes }, into ?? undefined),
              waiting,
            );
          } catch (error) {
            if (!(error instanceof LeftScreen)) {
              showToast(
                t("studio.composer.fileFailed", { name: file.name, reason: describeError(error, t) }),
                "bad",
              );
            }
            return false;
          }
          kept.current.set(file.uri, attachment);
        }
        attached.push(attachment);
      }
      const images = [...draft.images];
      const text = composeMessage({
        text: draft.text,
        remark: draft.remark,
        screenshot: draft.screenshot === null ? -1 : images.indexOf(draft.screenshot),
        element: draft.element,
        edits: draft.edits,
        files: attached,
      });
      // The agent server may take minutes to start, and the phone be put away meanwhile: looked at before each try.
      const deliver = <Answer>(call: () => Promise<Answer>): Promise<Answer> =>
        whenAgentReady(async () => {
          await assertStillAgreed(reader, destination);
          return call();
        }, waiting);
      setPending({
        conversationId: into,
        text,
        images,
        sentBefore: into === null ? 0 : userMessageCount(conversation.events),
      });
      let id = into;
      if (into === null) {
        const started = await deliver(() => api.studio.start(target, { text, images, ...asked }));
        id = started.id;
        await refresh(studioKeys.app(target));
        // The message follows into the conversation it started, unless the screen was left meanwhile.
        if (!alive()) {
          return false;
        }
        setPending((current) => (current === null ? null : { ...current, conversationId: started.id }));
        onStarted(started.id);
      } else {
        await deliver(() => api.studio.send(target, into, { text, images, ...asked }));
        conversation.refresh();
      }
      if (draft.remark !== null && id !== null) {
        await handOver(draft.remark, id);
      }
      return true;
    } catch (error) {
      if (error instanceof LeftScreen) {
        return false;
      }
      setPending(null);
      showToast(describeError(error, t), "bad");
      const code = (error as { code?: unknown } | null)?.code;
      // Someone showed an earlier version meanwhile: the screen says so, and how to go back.
      if (code === "studio_viewing_version") {
        refresh(studioKeys.app(target)).catch(() => undefined);
      }
      // The model was taken away meanwhile, or is another one: the screen shows what there is now.
      if (code === "studio_model_unknown" || code === PROVIDER_CHANGED) {
        conversation.refresh();
        refresh(studioKeys.models).catch(() => undefined);
      }
      return false;
    } finally {
      setSending(false);
    }
  };

  /**
   * Bringing an earlier version back is the agent's to do, as a new version: the current one comes back
   * in the preview first, then a message asks for it.
   */
  const restore = async (version: StudioVersion): Promise<void> => {
    if (app.viewing !== null) {
      try {
        await whenAgentReady(() => api.studio.currentVersion(target), waiting);
        await refresh(studioKeys.app(target));
      } catch (error) {
        if (!(error instanceof LeftScreen)) {
          showToast(describeError(error, t), "bad");
        }
        return;
      }
    }
    const when = formatDate(version.at, language);
    await send(wordsAlone(`${t("studio.versions.restoreMessage", { when })}\n\n${restoreBlock(version)}`));
  };

  const stop = async (): Promise<void> => {
    if (conversationId === null) {
      return;
    }
    setStopping(true);
    try {
      await api.studio.stop(target, conversationId);
      conversation.refresh();
    } catch (error) {
      showToast(describeError(error, t), "bad");
    } finally {
      setStopping(false);
    }
  };

  return { send, restore, stop, sending, stopping, agentStarting, pending };
}
