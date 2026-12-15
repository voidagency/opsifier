import { BINDING_HEADER } from "../core/auth";

/** A request the panel refused, with what it answered: whole in the message, for a test that didn't expect it. */
export class PanelRefusal extends Error {
  override readonly name = "PanelRefusal";

  constructor(
    readonly status: number,
    readonly body: string,
    asked: string,
  ) {
    super(`${asked}: ${status} ${body}`);
  }
}

/** A running panel, called over the network the way its web pages do. Paths start after `/api/v1`. */
export interface E2ePanel {
  /** As the account that OPSIFIER_E2E_EMAIL and OPSIFIER_E2E_PASSWORD name. */
  signIn(): Promise<void>;
  /** For an answer that isn't JSON, or a refusal to look at. */
  send(path: string, init?: RequestInit): Promise<Response>;
  /** Throws {@link PanelRefusal} for anything but a success. */
  api<T>(path: string, method?: string, body?: unknown): Promise<T>;
}

const asJson = (body: unknown): RequestInit =>
  body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } };

export function e2ePanel(base: string): E2ePanel {
  /** The session's cookie and, over plain HTTP, the second secret that signing in gives out with it. */
  let session: Record<string, string> = {};

  const send: E2ePanel["send"] = (path, init = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        origin: new URL(base).origin,
        // A build can outlast a keep-alive: a socket closed by the server would reset the next request.
        connection: "close",
        ...session,
        ...(init.headers as Record<string, string> | undefined),
      },
    });

  const ask = async (path: string, method: string, body: unknown): Promise<[Response, string]> => {
    const response = await send(path, { method, ...asJson(body) });
    const text = await response.text();
    if (!response.ok) {
      throw new PanelRefusal(response.status, text, `${method} ${path}`);
    }
    return [response, text];
  };

  return {
    send,
    async signIn() {
      session = {};
      const [response, text] = await ask("/auth/login", "POST", {
        email: process.env.OPSIFIER_E2E_EMAIL,
        password: process.env.OPSIFIER_E2E_PASSWORD,
      });
      const { binding } = JSON.parse(text) as { binding?: string | null };
      session = {
        cookie: response.headers.get("set-cookie")?.split(";", 1)[0] ?? "",
        ...(typeof binding === "string" ? { [BINDING_HEADER]: binding } : {}),
      };
    },
    async api<T>(path: string, method = "GET", body?: unknown) {
      const [, text] = await ask(path, method, body);
      return (text === "" ? undefined : JSON.parse(text)) as T;
    },
  };
}
