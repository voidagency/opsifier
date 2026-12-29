/**
 * The little of Markdown an agent writes in its answers, read into blocks the app draws itself: no page,
 * no script, and only addresses of the web behind its links.
 */
export interface Words {
  kind: "words";
  text: string;
  bold?: true;
  italic?: true;
  struck?: true;
}
export type Inline = Words | { kind: "code"; text: string } | { kind: "link"; text: string; href: string };

export interface ListItem {
  inlines: Inline[];
  /** How far in it is: 0 for the list itself. */
  depth: number;
  /** What stands before it: a dash, or its number. */
  marker: string;
  /** A box to tick, and whether it is; null for an ordinary item. */
  ticked: boolean | null;
}

export type Block =
  | { kind: "paragraph"; inlines: Inline[] }
  | { kind: "heading"; level: number; inlines: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "list"; items: ListItem[] }
  | { kind: "table"; header: Inline[][]; rows: Inline[][][] }
  | { kind: "rule" };

/** A web address, or null: nothing else opens from an answer. */
export function webAddress(value: string): string | null {
  return /^https?:\/\/[^\s<>"]+$/i.test(value) ? value : null;
}

type Style = Pick<Words, "bold" | "italic" | "struck">;

const MARKS: { mark: string; style: keyof Style }[] = [
  { mark: "**", style: "bold" },
  { mark: "__", style: "bold" },
  { mark: "~~", style: "struck" },
  { mark: "*", style: "italic" },
  { mark: "_", style: "italic" },
];

const isWord = (character: string | undefined): boolean =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** The words of a line, with what is said strongly, what is code, and where it leads. */
export function readInlines(text: string, style: Style = {}): Inline[] {
  const found: Inline[] = [];
  let plain = "";
  // A mark whose end is nowhere further has none for the rest of the line either: it is looked for once.
  const unclosed = new Set<string>();
  const closing = (mark: string, from: number): number => {
    if (unclosed.has(mark)) {
      return -1;
    }
    const at = text.indexOf(mark, from);
    if (at === -1) {
      unclosed.add(mark);
    }
    return at;
  };
  const flush = () => {
    if (plain !== "") {
      found.push({ kind: "words", text: plain, ...style });
      plain = "";
    }
  };

  let at = 0;
  while (at < text.length) {
    const character = text[at] as string;
    if (character === "\\" && /[\\`*_~[\]()#+\-.!|>]/.test(text[at + 1] ?? "")) {
      plain += text[at + 1];
      at += 2;
      continue;
    }
    if (character === "`") {
      const fence = /^`+/.exec(text.slice(at, at + 3))?.[0] ?? "`";
      const end = closing(fence, at + fence.length);
      if (end > at) {
        flush();
        found.push({ kind: "code", text: text.slice(at + fence.length, end).trim() });
        at = end + fence.length;
        continue;
      }
    }
    if (character === "[") {
      const link = /^\[([^\]]{1,300})\]\(([^()\s]{1,2000})(?:\s+"[^"]{0,200}")?\)/.exec(
        text.slice(at, at + 2_600),
      );
      if (link !== null) {
        flush();
        const href = webAddress(link[2] as string);
        // An address the app does not open stays readable: its words, then where it was to lead.
        found.push(
          href === null
            ? { kind: "words", text: link[1] as string, ...style }
            : { kind: "link", text: link[1] as string, href },
        );
        at += link[0].length;
        continue;
      }
    }
    if (character === "h" && !isWord(text[at - 1])) {
      const address = /^https?:\/\/[^\s<>"'`)\]]+/i.exec(text.slice(at, at + 2_000))?.[0];
      if (address !== undefined) {
        // The full stop that ends the sentence is not the address's.
        const href = address.replace(/[.,;:!?]+$/, "");
        flush();
        found.push({ kind: "link", text: href, href });
        at += href.length;
        continue;
      }
    }
    const opened = MARKS.find(
      ({ mark, style: name }) =>
        style[name] === undefined && text.startsWith(mark, at) && !/\s/.test(text[at + mark.length] ?? " "),
    );
    // An underscore inside a word is part of its name, as in `snake_case`.
    if (opened !== undefined && !(opened.mark.startsWith("_") && isWord(text[at - 1]))) {
      const from = at + opened.mark.length;
      const end = closing(opened.mark, from + 1);
      if (end > from && !/\s/.test(text[end - 1] ?? " ")) {
        flush();
        found.push(...readInlines(text.slice(from, end), { ...style, [opened.style]: true }));
        at = end + opened.mark.length;
        continue;
      }
    }
    plain += character;
    at += 1;
  }
  flush();
  return found;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,4}[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?/;
const DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
/** Quotes inside quotes, at most. */
const MAX_DEPTH = 4;

const cellsOf = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());

/** Reads a whole answer, block after block. */
export function readMarkdown(source: string, depth = 0): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ kind: "paragraph", inlines: readInlines(paragraph.join("\n")) });
      paragraph = [];
    }
  };

  let at = 0;
  while (at < lines.length) {
    const line = lines[at] as string;
    const fence = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      endParagraph();
      const code: string[] = [];
      at += 1;
      while (at < lines.length && !(lines[at] as string).trim().startsWith(fence)) {
        code.push(lines[at] as string);
        at += 1;
      }
      at += 1;
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    if (line.trim() === "") {
      endParagraph();
      at += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      endParagraph();
      blocks.push({
        kind: "heading",
        level: (heading[1] as string).length,
        inlines: readInlines(heading[2] as string),
      });
      at += 1;
      continue;
    }
    if (RULE.test(line)) {
      endParagraph();
      blocks.push({ kind: "rule" });
      at += 1;
      continue;
    }
    if (QUOTE.test(line) && depth < MAX_DEPTH) {
      endParagraph();
      const quoted: string[] = [];
      while (at < lines.length && QUOTE.test(lines[at] as string)) {
        quoted.push((lines[at] as string).replace(QUOTE, ""));
        at += 1;
      }
      blocks.push({ kind: "quote", blocks: readMarkdown(quoted.join("\n"), depth + 1) });
      continue;
    }
    if (line.includes("|") && DIVIDER.test(lines[at + 1] ?? "") && (lines[at + 1] as string).includes("-")) {
      endParagraph();
      const header = cellsOf(line);
      const rows: Inline[][][] = [];
      at += 2;
      while (
        at < lines.length &&
        (lines[at] as string).includes("|") &&
        (lines[at] as string).trim() !== ""
      ) {
        const cells = cellsOf(lines[at] as string);
        rows.push(header.map((_, column) => readInlines(cells[column] ?? "")));
        at += 1;
      }
      blocks.push({ kind: "table", header: header.map((cell) => readInlines(cell)), rows });
      continue;
    }
    if (ITEM.test(line)) {
      endParagraph();
      const items: ListItem[] = [];
      while (at < lines.length) {
        const item = ITEM.exec(lines[at] as string);
        if (item !== null) {
          const marker = item[2] as string;
          const box = /^\[([ xX])\]\s+(.*)$/.exec(item[3] as string);
          items.push({
            depth: Math.min(4, Math.floor((item[1] as string).replaceAll("\t", "    ").length / 2)),
            marker: /\d/.test(marker) ? marker.replace(")", ".") : "•",
            ticked: box === null ? null : box[1] !== " ",
            inlines: readInlines(box === null ? (item[3] as string) : (box[2] as string)),
          });
          at += 1;
          continue;
        }
        const next = lines[at] as string;
        const last = items.at(-1);
        // The rest of an item, on lines of its own under it.
        if (last !== undefined && /^\s{2,}\S/.test(next) && !FENCE.test(next)) {
          last.inlines.push({ kind: "words", text: "\n" }, ...readInlines(next.trim()));
          at += 1;
          continue;
        }
        if (next.trim() === "" && ITEM.test(lines[at + 1] ?? "")) {
          at += 1;
          continue;
        }
        break;
      }
      blocks.push({ kind: "list", items });
      continue;
    }
    paragraph.push(line.trimEnd());
    at += 1;
  }
  endParagraph();
  return blocks;
}
