import { describe, expect, it, vi } from "vitest";
import { BEFORE_PAGE, destinationOf, fromPage, pageOf, toPage } from "./preview-bridge";

/** The least of a page the scripts need: enough to run them, and to hear what they say. */
function page() {
  const sent: unknown[] = [];
  const heard: { data: unknown; source: unknown }[] = [];
  const styles = new Map<string, { id: string; textContent: string; remove: () => void }>();
  const scripts: { src: string }[] = [];
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  class MessageEvent {
    data: unknown;
    constructor(
      readonly type: string,
      init: { data: unknown },
    ) {
      this.data = init.data;
    }
  }
  const window: Record<string, unknown> = {
    ReactNativeWebView: { postMessage: (text: string) => sent.push(JSON.parse(text)) },
    dispatchEvent: (event: { data: unknown; source: unknown }) => heard.push(event),
  };
  window.top = window;
  window.parent = window;
  const document = {
    getElementById: (id: string) => styles.get(id) ?? null,
    createElement: () => {
      const style = { id: "", textContent: "", remove: () => styles.delete(style.id) };
      return style;
    },
    documentElement: { append: (style: never) => styles.set((style as { id: string }).id, style) },
    scripts,
    head: { append: (script: { src: string }) => scripts.push(script) },
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)),
    removeEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.get(type)?.delete(listener),
  };
  const run = (script: string) =>
    new Function("window", "document", "MessageEvent", script)(window, document, MessageEvent);
  return { window, sent, heard, styles, scripts, listeners, run };
}

describe("the preview's page and the app", () => {
  it("gives the inspector a window to talk to, as the panel's frame does", () => {
    const { window, sent, run } = page();
    run(BEFORE_PAGE);
    expect(window.parent).not.toBe(window);
    (window.parent as Window).postMessage(
      { source: "opsifier-studio-preview", type: "ready", path: "/" },
      "*",
    );
    expect(sent).toEqual([{ source: "opsifier-studio-preview", type: "ready", path: "/" }]);
  });

  it("starts again an inspector that was faster than the app, once", () => {
    const { window, scripts, run } = page();
    const inspector = { src: "https://panel.example.com/studio-inspector.js" };
    scripts.push({ src: "https://shop.example.com/a.js" }, inspector);
    window.__opsifierStudioInspector = true;
    run(BEFORE_PAGE);
    expect(window.__opsifierStudioInspector).toBe(false);
    expect(scripts.map(({ src }) => src).slice(2)).toEqual([inspector.src]);
    window.__opsifierStudioInspector = true;
    run(BEFORE_PAGE);
    expect(scripts).toHaveLength(3);
  });

  it("leaves alone an inspector that comes after it, and a page without one", () => {
    for (const src of ["https://panel.example.com/studio-inspector.js", "https://shop.example.com/a.js"]) {
      const { scripts, run } = page();
      scripts.push({ src });
      run(BEFORE_PAGE);
      expect(scripts, src).toHaveLength(1);
    }
  });

  it("keeps a changed text on a return that comes as a letter, only while texts are changed", () => {
    vi.useFakeTimers();
    try {
      const { listeners, run } = page();
      const blur = vi.fn();
      const type = (data: string | null, isContentEditable = true) => {
        for (const listener of listeners.get("beforeinput") ?? []) {
          listener({ target: { isContentEditable, blur }, data });
        }
        vi.runAllTimers();
      };
      run(toPage({ type: "edit", on: true }));
      run(toPage({ type: "edit", on: true }));
      type("Tul");
      type(null);
      type("Tul\n", false);
      expect(blur).not.toHaveBeenCalled();
      type("Tul\n");
      expect(blur).toHaveBeenCalledTimes(1);
      run(toPage({ type: "edit", on: false }));
      type("Tul\n");
      expect(blur).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a frame inside the page as it is", () => {
    const inside = page();
    inside.window.top = {};
    inside.run(BEFORE_PAGE);
    expect(inside.window.parent).toBe(inside.window);
  });

  it("does not need what carries the page's words to be there first", () => {
    const { window, sent, run } = page();
    const carrier = window.ReactNativeWebView;
    window.ReactNativeWebView = undefined;
    run(BEFORE_PAGE);
    const say = (path: string) =>
      (window.parent as Window).postMessage(
        { source: "opsifier-studio-preview", type: "location", path },
        "*",
      );
    expect(() => say("/early")).not.toThrow();
    window.ReactNativeWebView = carrier;
    say("/");
    expect(sent).toEqual([{ source: "opsifier-studio-preview", type: "location", path: "/" }]);
  });

  it("speaks to the inspector as the Studio does, in the words the inspector knows", async () => {
    const { window, heard, styles, run } = page();
    run(BEFORE_PAGE);
    run(toPage({ type: "inspect", on: true }));
    expect(heard).toHaveLength(1);
    expect(heard[0]?.source).toBe(window.parent);
    expect(heard[0]?.data).toEqual({ source: "opsifier-studio", type: "inspect", on: true });
    // Everything can be touched while pointing, and no longer after.
    expect(styles.size).toBe(1);
    run(toPage({ type: "inspect", on: false }));
    expect(styles.size).toBe(0);

    // The words of the inspector the panel serves, read as they are.
    const served = (await import("../../../../web/public/studio-inspector.js?raw" as string)) as {
      default: string;
    };
    const inspector = served.default;
    for (const type of ["inspect", "edit", "ping", "remarks", "focus-remark"]) {
      expect(inspector, type).toContain(`data.type === "${type}"`);
    }
    expect(inspector).toContain('"opsifier-studio-preview"');
    expect(inspector).toContain("window.parent !== window");
    // What starts it again relies on: the mark it leaves, and the name it is served under.
    expect(inspector).toContain("if (window.__opsifierStudioInspector) {");
  });

  it("sends a remark's words as data, whatever they hold", () => {
    const { heard, run } = page();
    const text = `"}); alert(1); ({"</script>\u2028\n\`$\{x}\``;
    run(toPage({ type: "remarks", items: [{ id: "r1", text }] }));
    expect(heard[0]?.data).toEqual({
      source: "opsifier-studio",
      type: "remarks",
      items: [{ id: "r1", text }],
    });
  });

  it("reads the inspector's messages, and lets a site's own go", () => {
    expect(fromPage('{"source":"opsifier-studio-preview","type":"location","path":"/a"}')).toEqual({
      source: "opsifier-studio-preview",
      type: "location",
      path: "/a",
    });
    for (const other of [
      "",
      "hello",
      "[]",
      "null",
      '{"type":"ready"}',
      '{"source":"opsifier-studio-preview"}',
    ]) {
      expect(fromPage(other), other).toBeNull();
    }
    expect(
      fromPage(`{"source":"opsifier-studio-preview","type":"x","p":"${"a".repeat(200_001)}"}`),
    ).toBeNull();
  });
});

describe("where a link of the preview leads", () => {
  const where = (url: string, topFrame = true) =>
    destinationOf(url, {
      preview: "https://shop.example.com/fr",
      panel: "https://panel.example.com",
      topFrame,
    });

  it("stays in the window on the preview's own pages, and for a frame inside one", () => {
    expect(where("https://shop.example.com/contact?x=1")).toEqual({ kind: "here" });
    expect(where("about:blank")).toEqual({ kind: "here" });
    expect(where("https://maps.example.org/embed", false)).toEqual({ kind: "here" });
  });

  it("asks for a new address when the sign-in is over", () => {
    expect(
      where("https://panel.example.com/api/v1/studio/preview-signin?host=shop.example.com&to=%2Ffr%3Fa%3D1"),
    ).toEqual({ kind: "sign-in", path: "/fr?a=1" });
    expect(where("https://panel.example.com/api/v1/studio/preview-signin?to=//evil.example.com")).toEqual({
      kind: "sign-in",
      path: "/",
    });
  });

  it("opens the rest elsewhere, and nothing a site makes up", () => {
    const other = "https://elsewhere.example.org/";
    expect(where(other)).toEqual({ kind: "elsewhere", url: other });
    expect(where("mailto:hello@example.com")).toEqual({ kind: "elsewhere", url: "mailto:hello@example.com" });
    expect(where("https://panel.example.com/settings")).toEqual({
      kind: "elsewhere",
      url: "https://panel.example.com/settings",
    });
    for (const url of [
      "intent://x#Intent;end",
      "file:///etc/hosts",
      "javascript:alert(1)",
      "not an address",
    ]) {
      expect(where(url), url).toEqual({ kind: "nowhere" });
    }
  });

  it("takes a link as the page's own when the phone doesn't say, as Android never does", () => {
    const silent = (url: string) =>
      destinationOf(url, {
        preview: "https://shop.example.com/fr",
        panel: "https://panel.example.com",
        topFrame: undefined,
      });
    const other = "https://elsewhere.example.org/";
    expect(silent(other)).toEqual({ kind: "elsewhere", url: other });
    expect(silent("https://shop.example.com/contact")).toEqual({ kind: "here" });
    expect(silent("https://panel.example.com/api/v1/studio/preview-signin?to=/a")).toEqual({
      kind: "sign-in",
      path: "/a",
    });
  });

  it("compares pages by their path alone", () => {
    expect(pageOf("/fr/contact?a=1#b")).toBe("/fr/contact");
    expect(pageOf("")).toBe("/");
  });
});
