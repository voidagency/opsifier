import { isWithoutConsent, shortAddress } from "./trackers.mjs";

/** What a visit asked for in one period, such as before a choice. */
class Period {
  sent = new Map();
  /** The programs of the tools that were asked for, whether they came or not. */
  loaded = new Map();
  elsewhere = new Set();
  toolHosts = new Set();

  /** The tools that lack a program: refused, not found, or still awaited. What they do can't be seen. */
  get notLoaded() {
    return new Set([...this.loaded.values()].filter(({ hasCome }) => !hasCome).map(({ name }) => name));
  }
}

/**
 * Everything a visit asked of other sites, one period at a time. `trackers` knows the tools, and `isOther` whether an
 * address is another site's.
 */
export class Requests {
  #periods = [];
  #trackers;
  #isOther;

  constructor(trackers, isOther) {
    this.#trackers = trackers;
    this.#isOther = isOther;
    this.begin();
  }

  begin() {
    this.#periods.push(new Period());
  }

  get now() {
    return this.#periods.at(-1);
  }

  #lineOf = ({ name }, address) => `${name}: ${shortAddress(address)}`;

  asked(address) {
    if (!/^https?:/.test(address)) {
      return;
    }
    const tool = this.#trackers.of(address);
    if (tool !== null) {
      const list = tool.does === "send" ? this.now.sent : this.now.loaded;
      const line = this.#lineOf(tool, address);
      // Each page asks for it again: one that came once did come.
      if (!list.has(line)) {
        list.set(line, { ...tool, withoutConsent: isWithoutConsent(address), hasCome: false });
      }
      this.now.toolHosts.add(new URL(address).host);
    } else if (this.#isOther(address) && !this.#trackers.allows(address)) {
      this.now.elsewhere.add(new URL(address).host);
    }
  }

  came(address) {
    const tool = this.#trackers.of(address);
    const found = tool === null ? undefined : this.now.loaded.get(this.#lineOf(tool, address));
    if (found !== undefined) {
      found.hasCome = true;
    }
  }
}
