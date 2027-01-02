import type { MailAddress } from "@opsifier/contract";

/**
 * Reads a message as it was sent (RFC 5322 and 2045 to 2049). What it says comes from whoever wrote to the
 * mailbox: nothing here trusts a length, a name or a depth it gives, and what can't be read is left as it is.
 *
 * A message is handled as a string with one character for each byte, which is only turned into text once its
 * own headers have said how.
 */

const MAX_DEPTH = 10;
const MAX_PARTS = 200;
const MAX_HEADERS = 500;
const MAX_ADDRESSES = 1000;
const MAX_LINKS = 100;
const MAX_LINK_LENGTH = 2000;
/** How much of a text, and of a page, is given. */
export const MAX_TEXT_LENGTH = 200_000;
export const MAX_HTML_LENGTH = 1_000_000;

interface Header {
  name: string;
  /** As it was sent, its lines put together. */
  raw: string;
}

interface Part {
  headers: readonly Header[];
  body: string;
}

const bytesOf = (binary: string): Buffer => Buffer.from(binary, "latin1");

/** Bytes as text. A charset nobody knows is read as what most are, and each byte as a letter when it isn't that either. */
function textOf(bytes: Uint8Array, charset: string | undefined): string {
  for (const name of [charset, "utf-8"]) {
    if (name === undefined) {
      continue;
    }
    try {
      return new TextDecoder(name, { fatal: true }).decode(bytes);
    } catch {
      // Another name, or none that fits.
    }
  }
  return new TextDecoder("windows-1252").decode(bytes);
}

const fromQuoted = (text: string): string =>
  text
    .replace(/[ \t]+(?=\r?\n|$)/g, "")
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** Encoded words. Those that follow each other are one text, and a letter can be cut between two. */
function decodeWords(raw: string): string {
  const WORD = /=\?([^?\s]{1,60})\?([bq])\?([^?\s]*)\?=/gi;
  const pieces: Array<{ charset: string; binary: string } | string> = [];
  let end = 0;
  for (const match of raw.matchAll(WORD)) {
    const between = raw.slice(end, match.index);
    const before = pieces.at(-1);
    const [whole, charset = "", kind = "", content = ""] = match;
    const binary =
      kind.toLowerCase() === "b"
        ? Buffer.from(content, "base64").toString("latin1")
        : fromQuoted(content.replaceAll("_", " "));
    const name = charset.toLowerCase().replace(/\*.*$/, "");
    if (typeof before === "object" && /^\s*$/.test(between)) {
      if (before.charset === name) {
        before.binary += binary;
      } else {
        pieces.push({ charset: name, binary });
      }
    } else {
      pieces.push(between, { charset: name, binary });
    }
    end = match.index + whole.length;
  }
  pieces.push(raw.slice(end));
  return pieces
    .map((piece) =>
      typeof piece === "string"
        ? textOf(bytesOf(piece), undefined)
        : textOf(bytesOf(piece.binary), piece.charset),
    )
    .join("");
}

/** What a header says, on one line. */
export const readable = (raw: string): string =>
  decodeWords(raw)
    .replace(/\p{Cc}+/gu, " ")
    .trim();

function splitHeaders(binary: string): Part {
  const start = /^\r?\n/.exec(binary);
  const end = start === null ? /\r?\n\r?\n/.exec(binary) : null;
  const head = start === null ? binary.slice(0, end?.index ?? binary.length) : "";
  const body =
    start === null
      ? end === null
        ? ""
        : binary.slice(end.index + end[0].length)
      : binary.slice(start[0].length);
  const headers: Header[] = [];
  for (const line of head.split(/\r?\n/)) {
    const before = headers.at(-1);
    if (/^[ \t]/.test(line) && before !== undefined) {
      before.raw += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon > 0 && headers.length < MAX_HEADERS) {
      headers.push({ name: line.slice(0, colon).trim(), raw: line.slice(colon + 1).trim() });
    }
  }
  return { headers, body };
}

const headerOf = ({ headers }: Pick<Part, "headers">, name: string): string | undefined =>
  headers.find((header) => header.name.toLowerCase() === name)?.raw;

interface Labelled {
  value: string;
  params: ReadonlyMap<string, string>;
}

/** `text/plain; charset=utf-8`, with names cut in pieces or written with their charset (RFC 2231). */
function labelled(raw: string | undefined): Labelled {
  const [, value = "", rest = ""] = /^\s*([^;\s]*)\s*(.*)$/s.exec(raw ?? "") ?? [];
  const given = new Map<string, string>();
  for (const [, name = "", quoted, plain = ""] of rest.matchAll(
    /;\s*([^\s=;]{1,60})\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/g,
  )) {
    given.set(name.toLowerCase(), quoted === undefined ? plain : quoted.replace(/\\(.)/g, "$1"));
  }
  const params = new Map<string, string>();
  for (const [name, text] of given) {
    const [base = "", ...marks] = name.split("*");
    if (marks.length === 0) {
      params.set(name, decodeWords(text));
    } else if (!params.has(base) || !given.has(base)) {
      params.set(base, joined(given, base));
    }
  }
  return { value: value.toLowerCase(), params };
}

/** A value given as `name*`, or as `name*0`, `name*1` and so on, each with a `*` at its end when it is encoded. */
function joined(given: ReadonlyMap<string, string>, base: string): string {
  const pieces: Array<{ text: string; isEncoded: boolean }> = [];
  const whole = given.get(`${base}*`);
  if (whole !== undefined) {
    pieces.push({ text: whole, isEncoded: true });
  }
  for (let index = 0; whole === undefined && index < 100; index += 1) {
    const encoded = given.get(`${base}*${index}*`);
    const text = encoded ?? given.get(`${base}*${index}`);
    if (text === undefined) {
      break;
    }
    pieces.push({ text, isEncoded: encoded !== undefined });
  }
  let charset: string | undefined;
  const binary = pieces
    .map(({ text, isEncoded }, index) => {
      if (!isEncoded) {
        return text;
      }
      const start = index === 0 ? /^([^']*)'[^']*'/.exec(text) : null;
      charset = start?.[1] === "" ? undefined : (start?.[1] ?? charset);
      return text
        .slice(start?.[0].length ?? 0)
        .replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    })
    .join("");
  return textOf(bytesOf(binary), charset);
}

/** `Anna <anna@example.com>, team: b@example.com;`, as people. Comments are left out. */
export function addressesIn(raw: string | undefined): MailAddress[] {
  const found: MailAddress[] = [];
  const text = raw ?? "";
  let words = "";
  let address: string | null = null;
  const close = () => {
    const name = readable(words).replace(/\s+/g, " ");
    if (address !== null) {
      found.push({ name, address: readable(address) });
    } else if (name !== "") {
      found.push({ name: "", address: name });
    }
    words = "";
    address = null;
  };
  for (let at = 0; at < text.length && found.length < MAX_ADDRESSES; at += 1) {
    const letter = text[at];
    if (letter === '"') {
      const quoted = /^"((?:[^"\\]|\\.)*)"?/s.exec(text.slice(at, at + 2000));
      words += (quoted?.[1] ?? "").replace(/\\(.)/g, "$1");
      at += Math.max((quoted?.[0].length ?? 1) - 1, 0);
    } else if (letter === "(") {
      let depth = 0;
      for (; at < text.length; at += 1) {
        depth += text[at] === "(" ? 1 : text[at] === ")" ? -1 : 0;
        if (depth === 0) {
          break;
        }
      }
    } else if (letter === "<") {
      const end = text.indexOf(">", at);
      address = text.slice(at + 1, end === -1 ? undefined : end).trim();
      at = end === -1 ? text.length : end;
    } else if (letter === ":" && address === null) {
      // The name of a group, whose people follow.
      words = "";
    } else if (letter === "," || letter === ";") {
      close();
    } else {
      words += letter;
    }
  }
  close();
  return found;
}

/** What is between two lines that hold the boundary. What comes before the first and after the last is for nobody. */
function partsOf(body: string, boundary: string): string[] {
  const parts: string[] = [];
  const mark = `--${boundary}`;
  let start = -1;
  let at = body.startsWith(mark) ? 0 : body.indexOf(`\n${mark}`) + 1;
  while ((at > 0 || (at === 0 && body.startsWith(mark))) && parts.length < MAX_PARTS) {
    const rest = /^(--)?[ \t]*(?:\r?\n|$)/.exec(body.slice(at + mark.length, at + mark.length + 200));
    if (rest !== null) {
      if (start !== -1) {
        parts.push(body.slice(start, at).replace(/\r?\n$/, ""));
      }
      start = at + mark.length + rest[0].length;
      if (rest[1] !== undefined) {
        return parts;
      }
    }
    const next = body.indexOf(`\n${mark}`, at + mark.length - 1);
    at = next === -1 ? -1 : next + 1;
  }
  // A message that was cut has no last line.
  if (start !== -1 && parts.length < MAX_PARTS) {
    parts.push(body.slice(start));
  }
  return parts;
}

function contentOf({ headers, body }: Part): Buffer {
  const encoding = (headerOf({ headers }, "content-transfer-encoding") ?? "").trim().toLowerCase();
  if (encoding === "base64") {
    return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  }
  return bytesOf(encoding === "quoted-printable" ? fromQuoted(body) : body);
}

export interface MessageFile {
  name: string;
  type: string;
  content: Buffer;
}

export interface ReadMessage {
  headers: Array<{ name: string; value: string }>;
  from: MailAddress | null;
  to: MailAddress[];
  cc: MailAddress[];
  replyTo: MailAddress[];
  subject: string;
  text: string | null;
  html: string | null;
  cut: boolean;
  links: string[];
  files: MessageFile[];
}

const about = (part: Pick<Part, "headers">) => ({
  from: addressesIn(headerOf(part, "from"))[0] ?? null,
  to: addressesIn(headerOf(part, "to")),
  subject: readable(headerOf(part, "subject") ?? ""),
});

/** What is said of a message in a list, from its start alone. */
export const readHead = (start: Buffer): Pick<ReadMessage, "from" | "to" | "subject"> =>
  about(splitHeaders(start.toString("latin1")));

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const unescapeHtml = (text: string): string =>
  text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (whole, decimal, hex, name) => {
    if (name !== undefined) {
      return ENTITIES[name.toLowerCase()] ?? whole;
    }
    const code = decimal === undefined ? Number.parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** Where a message leads. An address in the text ends before the full stop of its sentence. */
function linksIn(text: string | null, html: string | null): string[] {
  const inPage = [...(html ?? "").matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)].map(
    ([, double, single, bare]) => unescapeHtml(double ?? single ?? bare ?? "").trim(),
  );
  const inText = [...(text ?? "").matchAll(/\bhttps?:\/\/[^\s<>"')\]]+/gi)].map(([link]) =>
    link.replace(/[.,;:!?]+$/, ""),
  );
  const links = [...inPage, ...inText].filter(
    (link) => /^(?:https?|mailto|tel):/i.test(link) && link.length <= MAX_LINK_LENGTH,
  );
  return [...new Set(links)].slice(0, MAX_LINKS);
}

/** A name for a file that has one, without the folders somebody may have put in it. */
const fileName = (given: string | undefined): string =>
  (given ?? "")
    .replace(/\p{Cc}+/gu, "")
    .split(/[/\\]/)
    .at(-1)
    ?.trim()
    .slice(0, 200) ?? "";

export function readMessage(content: Buffer): ReadMessage {
  const whole = splitHeaders(content.toString("latin1"));
  const texts: string[] = [];
  const pages: string[] = [];
  const files: MessageFile[] = [];
  let count = 0;

  const walk = (part: Part, depth: number): void => {
    count += 1;
    const type = labelled(headerOf(part, "content-type"));
    const kind = type.value === "" ? "text/plain" : type.value;
    const boundary = type.params.get("boundary") ?? "";
    if (kind.startsWith("multipart/") && boundary !== "" && depth < MAX_DEPTH) {
      for (const inner of partsOf(part.body, boundary)) {
        if (count < MAX_PARTS) {
          walk(splitHeaders(inner), depth + 1);
        }
      }
      return;
    }
    const placed = labelled(headerOf(part, "content-disposition"));
    const name = fileName(placed.params.get("filename") ?? type.params.get("name"));
    const bytes = contentOf(part);
    if (placed.value !== "attachment" && name === "" && (kind === "text/plain" || kind === "text/html")) {
      (kind === "text/html" ? pages : texts).push(textOf(bytes, type.params.get("charset")?.trim()));
      return;
    }
    files.push({
      name: name === "" ? `part-${files.length + 1}` : name,
      type: kind.slice(0, 100),
      content: bytes,
    });
  };
  walk(whole, 0);

  const text = texts.length === 0 ? null : texts.join("\n\n").replaceAll("\r\n", "\n");
  const html = pages.length === 0 ? null : pages.join("\n");
  return {
    ...about(whole),
    headers: whole.headers.map(({ name, raw }) => ({ name, value: readable(raw) })),
    cc: addressesIn(headerOf(whole, "cc")),
    replyTo: addressesIn(headerOf(whole, "reply-to")),
    text: text?.slice(0, MAX_TEXT_LENGTH) ?? null,
    html: html?.slice(0, MAX_HTML_LENGTH) ?? null,
    cut: (text?.length ?? 0) > MAX_TEXT_LENGTH || (html?.length ?? 0) > MAX_HTML_LENGTH,
    links: linksIn(text, html),
    files,
  };
}
