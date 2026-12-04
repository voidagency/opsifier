import type { CliLoginSession, CliLoginStarted } from "@opsifier/contract";

/** The two unauthenticated calls of the sign-in by code, as `panelApi` makes them. */
export interface LoginApi {
  startCliLogin(client: string, kind?: "mobile"): Promise<CliLoginStarted>;
  collectCliLogin(deviceCode: string): Promise<CliLoginSession | { status: "pending" }>;
}

export type LoginFailure = "refused" | "expired" | "cancelled";

export class LoginError extends Error {
  override readonly name = "LoginError";

  constructor(readonly reason: LoginFailure) {
    super(`Sign-in ${reason}.`);
  }
}

/** The HTTP status of a refusal from the panel, without depending on the client's class. */
export function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

export interface StartedLogin {
  started: CliLoginStarted;
  /** False on a panel from before the app: its session lasts a day, not 30. */
  longSession: boolean;
}

/**
 * Asks the panel to sign the app in. A panel from before the app does not know `kind` and refuses the
 * whole request: asked again without it, it still signs the app in, as it would the command line.
 */
export async function startAppLogin(api: LoginApi, client: string): Promise<StartedLogin> {
  try {
    return { started: await api.startCliLogin(client, "mobile"), longSession: true };
  } catch (error) {
    if (statusOf(error) !== 400) {
      throw error;
    }
    return { started: await api.startCliLogin(client), longSession: false };
  }
}

export interface WaitOptions {
  signal?: AbortSignal;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

function sleepFor(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new LoginError("cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, milliseconds);
    const stop = () => {
      clearTimeout(timer);
      reject(new LoginError("cancelled"));
    };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Asks for the session every few seconds, as the panel says, until a person answers in the panel.
 * The panel answers 410 for a request refused, expired or unknown: there is nothing left to wait for.
 */
export async function waitForApproval(
  api: LoginApi,
  started: CliLoginStarted,
  options: WaitOptions = {},
): Promise<CliLoginSession> {
  const sleep = options.sleep ?? sleepFor;
  const now = options.now ?? Date.now;
  const deadline = now() + started.expiresIn * 1000;
  while (now() < deadline) {
    await sleep(started.interval * 1000, options.signal);
    if (options.signal?.aborted === true) {
      throw new LoginError("cancelled");
    }
    let answer: CliLoginSession | { status: "pending" };
    try {
      answer = await api.collectCliLogin(started.deviceCode);
    } catch (error) {
      if (statusOf(error) === 410) {
        throw new LoginError("refused");
      }
      throw error;
    }
    if (answer.status === "approved") {
      return answer;
    }
  }
  throw new LoginError("expired");
}

/** What the panel lists the phone as, in its sessions and in the approval page: « Opsifier app on X ». */
export function deviceLabel(model: string | null | undefined, os: string): string {
  const name = (model ?? "").trim();
  const label = name === "" ? (os === "ios" ? "iPhone" : os === "android" ? "Android" : os) : name;
  return label.slice(0, 120);
}
