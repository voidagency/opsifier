/**
 * How the app and a preview's page talk. In the panel, the preview is a frame and the inspector it loads
 * talks to the window around it. Here nothing is around it: the app gives the page such a window before
 * its own scripts run, and speaks through it. The page is a site, not the app: what it sends is read
 * with the same care as in the panel, and it is told nothing but what to show.
 */

/**
 * Runs in the page before anything else. What carries its words to the app may only come after it.
 *
 * Android gives no such promise: this may run after the page's first scripts. An inspector that was
 * faster found no window around it and says nothing to anyone: it is started again.
 */
export const BEFORE_PAGE = `(() => {
  if (window.top !== window || window.parent !== window) return;
  const studio = {
    postMessage: (message) => { try { window.ReactNativeWebView.postMessage(JSON.stringify(message)); } catch {} },
  };
  try { Object.defineProperty(window, "parent", { configurable: true, value: studio }); } catch {}
  if (!window.__opsifierStudioInspector) return;
  const early = [...document.scripts].find((script) => /\\/studio-inspector\\.js(?:[?#]|$)/.test(script.src));
  if (!early) return;
  window.__opsifierStudioInspector = false;
  const again = document.createElement("script");
  again.src = early.src;
  document.head.append(again);
})(); true;`;

/**
 * iOS sends no click for a touch on something that isn't a link or a button, unless the page says it can
 * be pressed: while someone points at an element, everything can.
 */
const TOUCH_STYLE = "opsifier-studio-touch";
const touchable = (on: boolean) => `
  let style = document.getElementById("${TOUCH_STYLE}");
  if (${on}) {
    if (!style) {
      style = document.createElement("style");
      style.id = "${TOUCH_STYLE}";
      style.textContent = "* { cursor: pointer !important; -webkit-touch-callout: none !important; }";
      document.documentElement.append(style);
    }
  } else if (style) {
    style.remove();
  }`;

/**
 * Android's keyboards write « return » as a letter of the word being typed, with no key the inspector
 * can see: leaving the text, which keeps the change, is then done here.
 */
const returnKeeps = (on: boolean) => `
  window.__opsifierStudioReturn ??= ({ target, data }) => {
    if (target.isContentEditable && data?.includes("\\n")) setTimeout(() => target.blur(), 0);
  };
  document.${on ? "add" : "remove"}EventListener("beforeinput", window.__opsifierStudioReturn, true);`;

/** What the app tells the page, as the script that says it there. */
export type ToPage =
  | { type: "ping" }
  | { type: "inspect"; on: boolean }
  | { type: "edit"; on: boolean }
  | { type: "remarks"; items: readonly unknown[] }
  | { type: "focus-remark"; id: string };

export function toPage(message: ToPage): string {
  const data = JSON.stringify({ source: "opsifier-studio", ...message });
  const touch = message.type === "inspect" || message.type === "edit" ? touchable(message.on) : "";
  const keep = message.type === "edit" ? returnKeeps(message.on) : "";
  return `(() => {${touch}${keep}
  const event = new MessageEvent("message", { data: ${data}, origin: "null" });
  Object.defineProperty(event, "source", { value: window.parent });
  window.dispatchEvent(event);
})(); true;`;
}

/** Widens the page to a computer's window, drawn whole on the phone's width, or gives it back its own. */
export function pageWidth(wide: boolean): string {
  return `(() => {
  let tag = document.querySelector('meta[name="viewport"]');
  if (!tag) {
    tag = document.createElement("meta");
    tag.name = "viewport";
    document.head.append(tag);
  }
  if (tag.dataset.opsifierWas === undefined) tag.dataset.opsifierWas = tag.content;
  tag.content = ${wide ? '"width=1280"' : 'tag.dataset.opsifierWas || "width=device-width, initial-scale=1"'};
})(); true;`;
}

export interface FromPage {
  type: string;
  path?: unknown;
  element?: unknown;
  id?: unknown;
  before?: unknown;
  after?: unknown;
}

/** What the page sent, when it is the inspector's: anything else a site may post is let go. */
export function fromPage(data: string): FromPage | null {
  if (data.length > 200_000) {
    return null;
  }
  try {
    const message = JSON.parse(data) as unknown;
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return null;
    }
    const { source, type } = message as { source?: unknown; type?: unknown };
    return source === "opsifier-studio-preview" && typeof type === "string" ? (message as FromPage) : null;
  } catch {
    return null;
  }
}

/** Where a page's address leads, seen from the window that shows a preview. */
export type Destination =
  | { kind: "here" }
  /** The preview's sign-in is over: a new address is asked for, for this page. */
  | { kind: "sign-in"; path: string }
  /** Another site, or another app: not in this window. */
  | { kind: "elsewhere"; url: string }
  | { kind: "nowhere" };

export function destinationOf(
  url: string,
  {
    preview,
    panel,
    topFrame,
  }: {
    preview: string;
    panel: string;
    /** Android only asks about the page itself, and doesn't say so: nothing said is the page. */
    topFrame: boolean | undefined;
  },
): Destination {
  if (url === "about:blank" || url === "about:srcdoc") {
    return { kind: "here" };
  }
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { kind: "nowhere" };
  }
  const web = target.protocol === "https:" || target.protocol === "http:";
  if (topFrame === false) {
    // A map or a video in the page: a frame of the site's own.
    return web || target.protocol === "blob:" || target.protocol === "data:"
      ? { kind: "here" }
      : { kind: "nowhere" };
  }
  if (web && target.host === new URL(preview).host) {
    return { kind: "here" };
  }
  if (web && target.origin === new URL(panel).origin) {
    const to = target.searchParams.get("to");
    return target.pathname === "/api/v1/studio/preview-signin" || target.pathname === "/studio/open-preview"
      ? { kind: "sign-in", path: to?.startsWith("/") === true && !to.startsWith("//") ? to : "/" }
      : { kind: "elsewhere", url };
  }
  return web || target.protocol === "mailto:" || target.protocol === "tel:"
    ? { kind: "elsewhere", url }
    : { kind: "nowhere" };
}

/** A page's path alone, without its query or fragment: a remark's pin is on the page whatever they say. */
export function pageOf(path: string): string {
  try {
    return new URL(path, "https://preview.invalid").pathname;
  } catch {
    return path;
  }
}
