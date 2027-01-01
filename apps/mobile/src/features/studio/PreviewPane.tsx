import type { ServiceRef } from "@opsifier/client";
import {
  GITHUB_HOST,
  gitHostLabel,
  type ServiceStatus,
  type StudioAppDetail,
  type StudioRemark,
} from "@opsifier/contract";
import {
  readSelected,
  readTextEdit,
  type SelectedElement,
  type TextEdit,
} from "@opsifier/contract/studio-conversation";
import * as WebBrowser from "expo-web-browser";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Linking, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";
import { useI18n } from "../../i18n/I18nProvider";
import { formatMoment } from "../../lib/format";
import { statusOf } from "../../lib/login";
import { useServer } from "../../state/ServerContext";
import { useRefresh } from "../../state/use-server-query";
import { Button, Muted, StatusDot } from "../../ui/components";
import { describeError } from "../../ui/describe-error";
import { useKeyboardShown } from "../../ui/kit/AboveKeyboard";
import { IconButton } from "../../ui/kit/controls";
import { showMenu } from "../../ui/kit/menu";
import { showToast } from "../../ui/kit/toast";
import { space, usePalette } from "../../ui/theme";
import { serviceTone } from "../../ui/tones";
import {
  BEFORE_PAGE,
  destinationOf,
  fromPage,
  pageOf,
  pageWidth,
  type ToPage,
  toPage,
} from "./preview-bridge";
import { studioKeys } from "./queries";
import { syncNotice, useProjectSync } from "./use-project-sync";
import { siteNotice, useSiteRefresh } from "./use-site-refresh";

/** A page sent back to sign in this soon after it opened did not keep its sign-in: asking again would loop. */
const SIGNED_OUT_AT_ONCE_MS = 10_000;
/** The page is loaded again once the preview's server has read the version now in its folder. */
const VERSION_RELOAD_MS = 1_500;
/** How long after a page has loaded its inspector is waited for. */
const INSPECTOR_WAIT_MS = 2_500;
/** New packages make the preview start again, which shows once the project is read again. */
const RESTART_CHECK_MS = 2_000;

type Phase =
  | { kind: "idle" }
  | { kind: "opening" }
  | { kind: "shown"; url: string }
  /** Only the phone's own browser can answer what the server asks for. */
  | { kind: "locked" }
  | { kind: "failed"; reason: string };

type Mode = "inspect" | "edit";

/** A request to show a remark on the preview: `nonce` asks again for the same one. */
export interface RemarkFocus {
  id: string;
  nonce: number;
}

/**
 * The project's live preview, in a window of its own that knows neither the panel's session nor the
 * phone's browser: someone points at an element, changes a text or sees the remarks where they are.
 */
export function PreviewPane({
  target,
  app,
  visible,
  starting,
  onStart,
  answers,
  resuming,
  onResume,
  onSelected,
  onTextEdited,
  remarks,
  pinsOn,
  onTogglePins,
  focus,
  onRemarkTouched,
  versionBusy,
  onShowCurrent,
  onRestoreShown,
  onShare,
}: {
  target: ServiceRef;
  app: StudioAppDetail;
  visible: boolean;
  /** A start was asked for, and is not over. */
  starting: boolean;
  onStart: () => void;
  /** How many times the agent finished working since the screen is open: its changes are then to be seen. */
  answers: number;
  resuming: boolean;
  onResume: () => void;
  onSelected: (element: SelectedElement) => void;
  onTextEdited: (edit: TextEdit) => void;
  /** The remarks to pin on the page, when the pins are on. */
  remarks: readonly StudioRemark[];
  pinsOn: boolean;
  onTogglePins: () => void;
  focus: RemarkFocus | null;
  onRemarkTouched: (id: string) => void;
  versionBusy: boolean;
  onShowCurrent: () => void;
  onRestoreShown: () => void;
  onShare: () => void;
}) {
  const { api, server } = useServer();
  const { t, language } = useI18n();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardShown();
  const refresh = useRefresh();
  const web = useRef<WebView<object>>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [frameKey, setFrameKey] = useState(0);
  const [path, setPath] = useState("/");
  const [canGoBack, setCanGoBack] = useState(false);
  const [inspectable, setInspectable] = useState(false);
  // The page has loaded, long enough ago for its inspector to have said it is there.
  const [settled, setSettled] = useState(false);
  const [mode, setMode] = useState<Mode | null>(null);
  const [wide, setWide] = useState(false);
  // Each page that says it is ready is told again what to show.
  const [loads, setLoads] = useState(0);
  const status: ServiceStatus = app.previewStatus;
  const { paused, viewing, previewUrl } = app;

  const sync = useProjectSync(target, app.agentMode === "own" && paused === null);
  const [noticeHidden, setNoticeHidden] = useState(false);
  // A new answer is told, even after the last one was put away.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per answer
  useEffect(() => setNoticeHidden(false), [sync.result, sync.failed]);
  const restarted = sync.result?.previewRestarted === true;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per answer
  useEffect(() => {
    if (!restarted) {
      return;
    }
    const later = setTimeout(() => refresh(studioKeys.app(target)), RESTART_CHECK_MS);
    return () => clearTimeout(later);
  }, [sync.result]);
  const host = gitHostLabel(app.repository?.host ?? GITHUB_HOST);
  const mergeUrl = app.repository?.mergeUrl ?? null;
  const notice = viewing === null && !noticeHidden ? syncNotice(sync, host, t) : null;

  // Each opening has its number: an address that comes after another was asked for is not used.
  const opening = useRef(0);
  const openedAt = useRef(0);
  const open = useCallback(
    async (to: string) => {
      opening.current += 1;
      const mine = opening.current;
      setPhase({ kind: "opening" });
      setInspectable(false);
      setSettled(false);
      setMode(null);
      try {
        const { url } = await api.studio.openPreview(target, to);
        if (opening.current === mine) {
          openedAt.current = Date.now();
          setPath(to);
          setPhase({ kind: "shown", url });
          setFrameKey((key) => key + 1);
        }
      } catch (error) {
        if (opening.current === mine) {
          // A panel older than the app gives no such address: the browser signs in by itself.
          setPhase(
            statusOf(error) === 404
              ? { kind: "locked" }
              : { kind: "failed", reason: describeError(error, t) },
          );
        }
      }
    },
    [api, target, t],
  );

  const running = paused === null && status === "running" && previewUrl !== null;
  // The preview opens when someone looks at it, and again once it is back from a stop.
  useEffect(() => {
    if (!running) {
      opening.current += 1;
      setPhase({ kind: "idle" });
      setInspectable(false);
      setMode(null);
    }
  }, [running]);
  useEffect(() => {
    if (running && visible && phase.kind === "idle") {
      open(path).catch(() => undefined);
    }
  }, [running, visible, phase.kind, open, path]);

  const tell = useCallback((message: ToPage) => web.current?.injectJavaScript(toPage(message)), []);

  const reload = () => {
    setInspectable(false);
    setMode(null);
    if (phase.kind === "shown") {
      web.current?.reload();
    } else {
      open(path).catch(() => undefined);
    }
  };

  // A site that keeps its own image shows a change once its caches are empty: its page is loaded again then.
  const onSite = app.site !== null && paused === null;
  const site = useSiteRefresh(target, onSite, answers, reload);
  const aboutSite = onSite ? siteNotice(app, t) : null;

  // Another version is in the folder: the page is loaded again once its server has read it.
  const viewingSha = viewing?.sha ?? null;
  const shownVersion = useRef(viewingSha);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per version shown
  useEffect(() => {
    if (shownVersion.current === viewingSha) {
      return;
    }
    const wasViewing = shownVersion.current !== null;
    shownVersion.current = viewingSha;
    const later = setTimeout(reload, VERSION_RELOAD_MS);
    // An earlier version is on no branch: nothing was brought from its host while it was shown.
    if (wasViewing && viewingSha === null && sync.result?.reason === "detached") {
      sync.run();
    }
    return () => clearTimeout(later);
  }, [viewingSha]);

  // What the page needs of each remark to pin it: no more. Sent again only when it changes.
  const pins = useMemo(
    () =>
      remarks.map((remark) => ({
        id: remark.id,
        number: remark.number,
        path: remark.path,
        selector: remark.element?.selector ?? "",
        point: remark.point,
        status: remark.status,
        text: remark.text,
        author: remark.author,
      })),
    [remarks],
  );
  const pending = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each page that loads is told again
  useEffect(() => {
    if (!inspectable) {
      return;
    }
    tell({ type: "remarks", items: pinsOn ? pins : [] });
    if (pending.current !== null) {
      tell({ type: "focus-remark", id: pending.current });
      pending.current = null;
    }
  }, [inspectable, pinsOn, pins, loads, tell]);

  // A remark asked for is shown where it is: on the page shown, or once its own page has loaded.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new request is a new nonce
  useEffect(() => {
    const remark = focus === null ? undefined : remarks.find((one) => one.id === focus.id);
    if (remark === undefined || !running) {
      return;
    }
    if (inspectable && pageOf(remark.path) === pageOf(path)) {
      tell({ type: "focus-remark", id: remark.id });
    } else {
      pending.current = remark.id;
      open(remark.path).catch(() => undefined);
    }
  }, [focus?.nonce]);

  const receive = (data: string, from: string) => {
    const message = fromPage(data);
    if (message === null || previewUrl === null || hostOf(from) !== hostOf(previewUrl)) {
      return;
    }
    switch (message.type) {
      case "ready":
      case "location":
        if (typeof message.path === "string") {
          setPath(message.path.slice(0, 2_000));
        }
        if (message.type === "ready") {
          setInspectable(true);
          setLoads((count) => count + 1);
          // A new page knows nothing of the mode: it is told again.
          if (mode !== null) {
            tell({ type: mode, on: true });
          }
        }
        return;
      case "selected": {
        const element = readSelected(message.element);
        setMode(null);
        tell({ type: "inspect", on: false });
        if (element !== null) {
          onSelected(element);
        }
        return;
      }
      case "text-edited": {
        const edit = readTextEdit(message);
        if (edit !== null) {
          onTextEdited(edit);
        }
        return;
      }
      case "inspect-ended":
      case "edit-ended":
        setMode(null);
        return;
      case "remark":
        if (typeof message.id === "string") {
          onRemarkTouched(message.id);
        }
        return;
      default:
        return;
    }
  };

  // Asked for while the page loads, a mode starts once its inspector is there, or says why it can't.
  const change = (next: Mode) => {
    if (mode !== null && inspectable) {
      tell({ type: mode, on: false });
    }
    if (mode === next) {
      setMode(null);
      return;
    }
    setMode(next);
    if (inspectable) {
      tell({ type: next, on: true });
    }
  };
  // Android's « back » first undoes what was done here, the mode then the page, before it leaves the project.
  const pageBehind = canGoBack && phase.kind === "shown";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `change` reads nothing else that moves
  useEffect(() => {
    if (!visible || (mode === null && !pageBehind)) {
      return;
    }
    const pressed = BackHandler.addEventListener("hardwareBackPress", () => {
      if (mode === null) {
        web.current?.goBack();
      } else {
        change(mode);
      }
      return true;
    });
    return () => pressed.remove();
  }, [visible, mode, inspectable, pageBehind]);
  const unanswered = settled && !inspectable && mode !== null;
  useEffect(() => {
    if (unanswered) {
      setMode(null);
      showToast(t("studio.preview.unavailable"), "bad");
    }
  }, [unanswered, t]);
  const settling = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(settling.current), []);

  const outside = (url: string) => {
    (/^https?:/i.test(url) ? WebBrowser.openBrowserAsync(url) : Linking.openURL(url)).catch(() => undefined);
  };
  const shouldStart = (request: ShouldStartLoadRequest): boolean => {
    if (previewUrl === null) {
      return false;
    }
    const destination = destinationOf(request.url, {
      preview: previewUrl,
      panel: server.origin,
      topFrame: request.isTopFrame,
    });
    switch (destination.kind) {
      case "here":
        return true;
      case "sign-in":
        if (Date.now() - openedAt.current < SIGNED_OUT_AT_ONCE_MS) {
          setPhase({ kind: "locked" });
        } else {
          open(destination.path).catch(() => undefined);
        }
        return false;
      case "elsewhere":
        outside(destination.url);
        return false;
      case "nowhere":
        return false;
    }
  };

  const openRemarks = remarks.filter((remark) => remark.status !== "done").length;
  const inBrowser = () => {
    if (previewUrl !== null) {
      outside(new URL(path, previewUrl).toString());
    }
  };
  const menu = () =>
    showMenu(t, [
      canGoBack
        ? {
            label: t("studio.preview.back"),
            icon: "arrow-back-outline",
            onPress: () => web.current?.goBack(),
          }
        : null,
      phase.kind === "shown"
        ? {
            label: t(wide ? "studio.preview.narrow" : "studio.preview.wide"),
            icon: wide ? "phone-portrait-outline" : "desktop-outline",
            onPress: () => {
              setWide(!wide);
              web.current?.injectJavaScript(pageWidth(!wide));
            },
          }
        : null,
      onSite && !site.refreshing
        ? { label: t("studio.site.refresh"), icon: "refresh-circle-outline", onPress: site.run }
        : null,
      app.agentMode === "own" && paused === null && viewing === null
        ? { label: t("studio.sync.action", { host }), icon: "git-branch-outline", onPress: sync.run }
        : null,
      mergeUrl === null
        ? null
        : {
            label: t("studio.sync.merge", { host }),
            icon: "git-pull-request-outline",
            onPress: () => outside(mergeUrl),
          },
      { label: t("studio.links.title"), icon: "link-outline", onPress: onShare },
      previewUrl === null
        ? null
        : { label: t("studio.preview.browser"), icon: "open-outline", onPress: inBrowser },
    ]);

  const waiting = status === "starting" || (starting && status !== "running");
  const tone = paused !== null ? "off" : waiting ? "busy" : serviceTone(status);
  const shown = phase.kind === "shown";

  let body: ReactNode;
  if (paused !== null) {
    body = (
      <State title={t("studio.pause.pausedTitle")} text={t("studio.pause.pausedText")}>
        <Button label={t("studio.pause.resume")} loading={resuming} onPress={onResume} />
      </State>
    );
  } else if (waiting) {
    body = <State busy title={t("studio.preview.starting")} text={t("studio.preview.startingText")} />;
  } else if (status === "failing") {
    body = <State title={t("studio.preview.failing")} text={t("studio.preview.failingText")} />;
  } else if (status !== "running") {
    body = (
      <State title={t("studio.preview.stopped")} text={t("studio.preview.stoppedText")}>
        <Button label={t("studio.preview.start")} onPress={onStart} />
      </State>
    );
  } else if (previewUrl === null) {
    body = <State title={t("studio.preview.noAddress")} text={t("studio.preview.noAddressText")} />;
  } else if (phase.kind === "locked") {
    body = (
      <State title={t("studio.preview.locked")} text={t("studio.preview.lockedText")}>
        <Button label={t("studio.preview.browser")} onPress={inBrowser} />
      </State>
    );
  } else if (phase.kind === "failed") {
    body = (
      <State title={t("studio.preview.failed")} text={phase.reason}>
        <Button label={t("common.retry")} onPress={() => open(path).catch(() => undefined)} />
      </State>
    );
  } else if (phase.kind === "shown") {
    body = (
      <WebView<object>
        key={frameKey}
        ref={web}
        source={{ uri: phase.url }}
        style={{ flex: 1, backgroundColor: "#ffffff" }}
        accessibilityLabel={t("studio.preview.page", { path })}
        // Nothing of it outlives the window: no cookie, no storage, no cache shared with another.
        incognito
        sharedCookiesEnabled={false}
        thirdPartyCookiesEnabled={false}
        // Every address goes through `shouldStart`, which keeps the window to the preview's own pages.
        originWhitelist={["*"]}
        onShouldStartLoadWithRequest={shouldStart}
        setSupportMultipleWindows={false}
        injectedJavaScriptBeforeContentLoaded={BEFORE_PAGE}
        injectedJavaScriptBeforeContentLoadedForMainFrameOnly
        onMessage={(event) => receive(event.nativeEvent.data, event.nativeEvent.url)}
        onNavigationStateChange={(state) => setCanGoBack(state.canGoBack)}
        onLoadStart={() => {
          clearTimeout(settling.current);
          setInspectable(false);
          setSettled(false);
        }}
        onLoadEnd={() => {
          clearTimeout(settling.current);
          settling.current = setTimeout(() => setSettled(true), INSPECTOR_WAIT_MS);
          if (wide) {
            web.current?.injectJavaScript(pageWidth(true));
          }
          // A page already there when it was asked says so again.
          tell({ type: "ping" });
        }}
        onHttpError={(event) => {
          if (event.nativeEvent.statusCode === 401) {
            setPhase({ kind: "locked" });
          }
        }}
        onError={(event) => setPhase({ kind: "failed", reason: event.nativeEvent.description })}
        onContentProcessDidTerminate={() => web.current?.reload()}
        onRenderProcessGone={() => open(path).catch(() => undefined)}
        allowsInlineMediaPlayback
        webviewDebuggingEnabled={__DEV__}
        renderLoading={() => <State busy title={t("studio.preview.opening")} />}
        startInLoadingState
      />
    );
  } else {
    body = <State busy title={t("studio.preview.opening")} />;
  }

  return (
    <View style={styles.fill}>
      <View style={[styles.bar, { borderBottomColor: palette.rule }]}>
        <StatusDot tone={tone} />
        <Text
          style={[styles.path, { color: palette.muted }]}
          numberOfLines={1}
          ellipsizeMode="middle"
          accessibilityLabel={t("studio.preview.page", { path })}
        >
          {shown ? path : t(`studio.preview.status.${waiting ? "starting" : status}`)}
        </Text>
        <IconButton
          icon="locate-outline"
          label={t("studio.preview.inspect")}
          active={mode === "inspect"}
          disabled={!shown}
          onPress={() => change("inspect")}
        />
        <IconButton
          icon="create-outline"
          label={t("studio.preview.editText")}
          active={mode === "edit"}
          disabled={!shown}
          onPress={() => change("edit")}
        />
        <IconButton
          icon="chatbox-ellipses-outline"
          label={t("studio.preview.pins")}
          active={pinsOn}
          badge={openRemarks}
          disabled={!shown}
          onPress={onTogglePins}
        />
        <IconButton
          icon="reload"
          label={t("studio.preview.reload")}
          disabled={!running || phase.kind === "opening"}
          onPress={reload}
        />
        <IconButton icon="ellipsis-horizontal" label={t("common.more")} onPress={menu} />
      </View>
      {mode === null ? null : (
        <Strip
          text={t(mode === "inspect" ? "studio.preview.inspecting" : "studio.preview.editing")}
          aside={
            <Button
              label={t("studio.preview.endMode")}
              variant="secondary"
              compact
              onPress={() => change(mode)}
            />
          }
        />
      )}
      {viewing === null ? null : (
        <Strip
          text={t("studio.versions.banner", {
            when: formatMoment(viewing.at, language),
            subject: viewing.subject === "" ? t("studio.versions.untitled") : viewing.subject,
          })}
        >
          <Button
            label={t("studio.versions.back")}
            variant="secondary"
            compact
            loading={versionBusy}
            onPress={onShowCurrent}
          />
          <Button
            label={t("studio.versions.restore")}
            variant="secondary"
            compact
            disabled={versionBusy}
            onPress={onRestoreShown}
          />
        </Strip>
      )}
      {aboutSite === null ? null : <Strip text={aboutSite} />}
      {site.refreshing ? <Strip text={t("studio.site.refreshing")} /> : null}
      {site.trouble === null || site.refreshing || aboutSite !== null ? null : (
        <Strip text={site.trouble} onClose={site.dismiss} closeLabel={t("common.close")} />
      )}
      {/* The page keeps the room while someone points at it or writes in it. */}
      {notice === null || mode !== null ? null : (
        <Strip text={notice} onClose={() => setNoticeHidden(true)} closeLabel={t("common.close")} />
      )}
      <View style={[styles.fill, { marginBottom: keyboard ? 0 : insets.bottom }]}>{body}</View>
    </View>
  );
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/** Why no page shows, and what can be done about it. */
function State({
  title,
  text,
  busy = false,
  children,
}: {
  title: string;
  text?: string;
  busy?: boolean;
  children?: ReactNode;
}) {
  const palette = usePalette();
  return (
    <View style={[styles.state, { backgroundColor: palette.bg }]}>
      {busy ? <ActivityIndicator color={palette.muted} /> : null}
      <Text style={[styles.stateTitle, { color: palette.ink }]}>{title}</Text>
      {text === undefined ? null : <Muted style={styles.center}>{text}</Muted>}
      {children}
    </View>
  );
}

/** A line over the page: what is going on, and how to end it. */
function Strip({
  text,
  aside,
  children,
  onClose,
  closeLabel,
}: {
  text: string;
  /** What ends what the strip says, beside its words. */
  aside?: ReactNode;
  children?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
}) {
  const palette = usePalette();
  return (
    <View
      style={[styles.strip, { backgroundColor: palette.wash, borderBottomColor: palette.rule }]}
      accessibilityLiveRegion="polite"
    >
      <View style={styles.stripLine}>
        <Text style={[styles.stripText, { color: palette.ink }]}>{text}</Text>
        {aside}
        {onClose === undefined ? null : (
          <IconButton icon="close" size={18} label={closeLabel ?? text} onPress={onClose} />
        )}
      </View>
      {children === undefined ? null : <View style={styles.stripActions}>{children}</View>}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingLeft: space.lg,
    paddingRight: space.sm,
    minHeight: 46,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  path: { flex: 1, fontSize: 14, marginHorizontal: space.sm },
  state: { flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl, gap: space.md },
  stateTitle: { fontSize: 18, fontWeight: "700", textAlign: "center" },
  center: { textAlign: "center" },
  strip: {
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    gap: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stripLine: { flexDirection: "row", alignItems: "center", gap: space.sm },
  stripText: { flex: 1, fontSize: 14, lineHeight: 19 },
  stripActions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
});
