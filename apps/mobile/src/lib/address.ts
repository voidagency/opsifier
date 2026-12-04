/** Why an address typed in the app cannot be a panel's. */
export type AddressProblem = "empty" | "invalid" | "insecure" | "credentials";

export interface PanelAddress {
  /** `https://panel.example.com`, with nothing after it: where every call goes. */
  origin: string;
  /** What the app shows: `panel.example.com`, with the port when it is not the usual one. */
  host: string;
  /** Names the server in storage and in the app's addresses. */
  id: string;
}

export type ParsedAddress = { ok: true; address: PanelAddress } | { ok: false; problem: AddressProblem };

/**
 * Reads what a person typed or pasted: `panel.example.com`, or an address copied from the browser,
 * path and all. Only the panel's origin is kept, since the API lives at its root. HTTPS only, unless
 * `allowHttp`: phones refuse plain HTTP to a named server, and a session must not travel in the clear.
 */
export function parsePanelAddress(input: string, options: { allowHttp?: boolean } = {}): ParsedAddress {
  const trimmed = input.trim();
  if (trimmed === "") {
    return { ok: false, problem: "empty" };
  }
  const written = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(written);
  } catch {
    return { ok: false, problem: "invalid" };
  }
  if (url.hostname === "" || /\s/.test(trimmed)) {
    return { ok: false, problem: "invalid" };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && options.allowHttp === true)) {
    return { ok: false, problem: url.protocol === "http:" ? "insecure" : "invalid" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, problem: "credentials" };
  }
  return { ok: true, address: { origin: url.origin, host: url.host, id: serverIdFor(url) } };
}

/** Letters, digits, dots, dashes and underscores only: what a secure store accepts as a key. */
export function serverIdFor(url: URL): string {
  const host = url.hostname.replace(/[^A-Za-z0-9.-]/g, "_");
  return url.port === "" ? host : `${host}_${url.port}`;
}
