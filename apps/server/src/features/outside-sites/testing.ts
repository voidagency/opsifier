import { type Answer, NoAnswer, type Reach, type Shown, type Silence } from "./reach";

export const HOST = "www.shop.example";
export const NOW = Date.parse("2026-12-01T00:00:00Z");
export const DAY = 86_400_000;

type Reply = Partial<Omit<Answer, "headers">> & { headers?: Record<string, string> };
/** What one address does: always the same, or one thing after the other, the last for good. */
export type Behaviour = Reply | Silence | (Reply | Silence)[];

export const GOOD: Shown = {
  problem: null,
  start: NOW - 30 * DAY,
  end: NOW + 60 * DAY,
  names: [HOST],
  issuer: "Test Authority",
  pem: "the certificate",
};

/** A site somebody else runs, as far as a visitor can tell. */
export class StandIn implements Reach {
  readonly asked: string[] = [];
  readonly trusted: (string | undefined)[] = [];
  names: string[] = ["192.0.2.7"];
  shown: Shown | Silence = GOOD;
  zone: Record<string, string[] | null> = {};
  pages: Record<string, Behaviour> = { "/": {} };

  constructor(changes: Partial<Pick<StandIn, "pages" | "shown" | "zone" | "names">> = {}) {
    Object.assign(this, changes, { pages: { ...this.pages, ...changes.pages } });
  }

  async addresses() {
    if (this.names.length === 0) {
      throw new NoAnswer("no_name");
    }
    return this.names.map((address) => ({ address, family: 4 as const }));
  }

  async certificate() {
    if (typeof this.shown === "string") {
      throw new NoAnswer(this.shown);
    }
    return this.shown;
  }

  async get(
    url: URL,
    { trust, maxBytes }: Parameters<Reach["get"]>[1],
    _signal?: AbortSignal,
  ): Promise<Answer> {
    const name = url.protocol === "https:" ? url.pathname + url.search : url.href;
    this.asked.push(name);
    this.trusted.push(trust);
    const behaviour = this.pages[name];
    const turn = this.asked.filter((one) => one === name).length - 1;
    const reply = Array.isArray(behaviour) ? (behaviour[turn] ?? behaviour.at(-1)) : behaviour;
    if (typeof reply === "string") {
      throw new NoAnswer(reply);
    }
    if (reply === undefined && url.protocol === "http:") {
      throw new NoAnswer("refused");
    }
    const { status = 200, headers = {}, body = "", cut = false } = reply ?? { status: 404 };
    return { status, headers, body: body.slice(0, maxBytes), cut: cut || body.length > maxBytes };
  }

  async records(type: string, name: string) {
    return this.zone[`${type} ${name}`] ?? (this.zone[`${type} ${name}`] === null ? null : []);
  }
}
