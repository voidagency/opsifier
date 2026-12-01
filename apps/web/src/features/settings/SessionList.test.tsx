// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp, SIGNED_IN } from "../../testing/appHarness";
import { describeBrowser } from "./sessions";

afterEach(resetApp);

const CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const at = (offset: number) => new Date(Date.now() + offset).toISOString();

const SESSIONS = {
  sessions: [
    {
      id: "s1",
      kind: "browser",
      client: null,
      userAgent: CHROME_MAC,
      ip: "203.0.113.7",
      createdAt: at(-3_600_000),
      lastUsedAt: at(0),
      expiresAt: at(86_400_000),
      current: true,
    },
    {
      id: "s2",
      kind: "mobile",
      client: "Ada's phone",
      userAgent: null,
      ip: "198.51.100.4",
      createdAt: at(-86_400_000),
      lastUsedAt: at(-300_000),
      expiresAt: at(30 * 86_400_000),
      current: false,
    },
    {
      id: "s3",
      kind: "command-line",
      client: "build-box",
      userAgent: null,
      ip: null,
      createdAt: at(-7_200_000),
      lastUsedAt: null,
      expiresAt: at(80_000_000),
      current: false,
    },
  ],
};

describe("where the account is signed in", () => {
  it("names each session the way a person recognises it, this one marked", async () => {
    installFakeServer({ "GET /auth/session": SIGNED_IN, "GET /me/sessions": SESSIONS });
    renderApp("/settings/user/authentication");

    expect(await screen.findByText("Chrome on macOS")).toBeTruthy();
    expect(screen.getByText("Opsifier app on Ada's phone")).toBeTruthy();
    expect(screen.getByText("Command line on build-box")).toBeTruthy();
    expect(screen.getByText("This session")).toBeTruthy();
    expect(screen.getByText(/198\.51\.100\.4/)).toBeTruthy();
    // The session in use is ended by signing out, not from this list.
    expect(screen.queryByRole("button", { name: "Sign out Chrome on macOS" })).toBeNull();
  });

  it("signs a lost phone out once asked to", async () => {
    const server = installFakeServer({
      "GET /auth/session": SIGNED_IN,
      "GET /me/sessions": SESSIONS,
      "DELETE /me/sessions/s2": { ok: true },
    });
    renderApp("/settings/user/authentication");

    fireEvent.click(await screen.findByRole("button", { name: "Sign out Opsifier app on Ada's phone" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/Opsifier app on Ada's phone will have to sign in again/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Sign out" }));

    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "DELETE" && call.path === "/me/sessions/s2")).toBe(
        true,
      ),
    );
  });
});

describe("telling a browser by how it describes itself", () => {
  it.each([
    [CHROME_MAC, "Chrome", "macOS"],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      "Safari",
      "iOS",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
      "Firefox",
      "Windows",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      "Edge",
      "Windows",
    ],
    [
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      "Chrome",
      "Android",
    ],
    ["curl/8.7.1", null, null],
    [null, null, null],
  ])("reads %s", (agent, browser, system) => {
    expect(describeBrowser(agent)).toEqual({ browser, system });
  });
});
