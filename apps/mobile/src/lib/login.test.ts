import type { CliLoginSession, CliLoginStarted } from "@opsifier/contract";
import { describe, expect, it, vi } from "vitest";
import { deviceLabel, type LoginApi, LoginError, startAppLogin, waitForApproval } from "./login";

const started: CliLoginStarted = {
  deviceCode: "device-secret",
  userCode: "ABCD-EFGH",
  verificationPath: "/cli-login?code=ABCD-EFGH",
  expiresIn: 600,
  interval: 3,
};

const session: CliLoginSession = {
  status: "approved",
  token: "session-token",
  expiresAt: "2027-01-02T00:00:00.000Z",
  user: { id: "u1", email: "ops@example.com", role: "admin", twoFactorEnabled: true, hostAdmin: true },
};

const refusal = (status: number) => Object.assign(new Error("refused"), { status });

function fakeApi(overrides: Partial<LoginApi> = {}): LoginApi {
  return {
    startCliLogin: vi.fn(async () => started),
    collectCliLogin: vi.fn(async () => session),
    ...overrides,
  };
}

/** A clock that moves only when the loop sleeps, so no test waits for real. */
function fakeTime() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (milliseconds: number) => {
      sleeps.push(milliseconds);
      now += milliseconds;
    },
    sleeps,
  };
}

describe("signing the app in to a panel", () => {
  it("asks for an app's session, which lasts 30 days", async () => {
    const api = fakeApi();
    await expect(startAppLogin(api, "iPhone 17")).resolves.toEqual({ started, longSession: true });
    expect(api.startCliLogin).toHaveBeenCalledWith("iPhone 17", "mobile");
  });

  it("asks again without the kind when the panel is older than the app", async () => {
    const startCliLogin = vi.fn(async (_client: string, kind?: string) => {
      if (kind !== undefined) {
        throw refusal(400);
      }
      return started;
    });
    await expect(startAppLogin(fakeApi({ startCliLogin }), "Pixel")).resolves.toEqual({
      started,
      longSession: false,
    });
    expect(startCliLogin).toHaveBeenLastCalledWith("Pixel");
  });

  it("passes on any other refusal", async () => {
    const api = fakeApi({ startCliLogin: vi.fn(async () => Promise.reject(refusal(503))) });
    await expect(startAppLogin(api, "Pixel")).rejects.toMatchObject({ status: 503 });
  });

  it("asks at the pace the panel gives until someone approves", async () => {
    const time = fakeTime();
    const answers = [{ status: "pending" as const }, { status: "pending" as const }, session];
    const api = fakeApi({ collectCliLogin: vi.fn(async () => answers.shift() ?? session) });
    await expect(waitForApproval(api, started, time)).resolves.toEqual(session);
    expect(time.sleeps).toEqual([3000, 3000, 3000]);
    expect(api.collectCliLogin).toHaveBeenCalledWith("device-secret");
  });

  it("stops when the panel says the request is refused, expired or unknown", async () => {
    const api = fakeApi({ collectCliLogin: vi.fn(async () => Promise.reject(refusal(410))) });
    await expect(waitForApproval(api, started, fakeTime())).rejects.toEqual(new LoginError("refused"));
  });

  it("gives up once the request has expired", async () => {
    const api = fakeApi({ collectCliLogin: vi.fn(async () => ({ status: "pending" as const })) });
    const time = fakeTime();
    await expect(waitForApproval(api, { ...started, expiresIn: 9 }, time)).rejects.toEqual(
      new LoginError("expired"),
    );
    expect(time.sleeps).toHaveLength(3);
  });

  it("stops at once when the person cancels", async () => {
    const controller = new AbortController();
    const api = fakeApi({ collectCliLogin: vi.fn(async () => ({ status: "pending" as const })) });
    const waiting = waitForApproval(api, started, { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toEqual(new LoginError("cancelled"));
    expect(api.collectCliLogin).not.toHaveBeenCalled();
  });

  it("names the phone by its model, or by its system when the model is unknown", () => {
    expect(deviceLabel("iPhone 17 Pro", "ios")).toBe("iPhone 17 Pro");
    expect(deviceLabel(null, "ios")).toBe("iPhone");
    expect(deviceLabel("  ", "android")).toBe("Android");
    expect(deviceLabel("x".repeat(200), "android")).toHaveLength(120);
  });
});
