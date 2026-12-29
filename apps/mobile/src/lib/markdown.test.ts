import { describe, expect, it } from "vitest";
import { type Block, readInlines, readMarkdown, webAddress } from "./markdown";

const words = (text: string, style = {}) => ({ kind: "words", text, ...style });

describe("a line of an answer", () => {
  it("reads what is bold, italic, struck and code", () => {
    expect(readInlines("Done: **two** files, *one* left, ~~none~~ in `src/app.tsx`.")).toEqual([
      words("Done: "),
      words("two", { bold: true }),
      words(" files, "),
      words("one", { italic: true }),
      words(" left, "),
      words("none", { struck: true }),
      words(" in "),
      { kind: "code", text: "src/app.tsx" },
      words("."),
    ]);
  });

  it("reads marks inside marks, and code holding marks as it is", () => {
    expect(readInlines("**all _of_ it** and `**not this**`")).toEqual([
      words("all ", { bold: true }),
      words("of", { bold: true, italic: true }),
      words(" it", { bold: true }),
      words(" and "),
      { kind: "code", text: "**not this**" },
    ]);
  });

  it("leaves alone a name with underscores, a product and a mark that never ends", () => {
    expect(readInlines("MY_API_KEY = 2 * 3 * 4 and **never closed")).toEqual([
      words("MY_API_KEY = 2 * 3 * 4 and **never closed"),
    ]);
  });

  it("opens addresses of the web, and nothing else", () => {
    expect(readInlines("See [the page](https://example.com/a) or https://example.com/b.")).toEqual([
      words("See "),
      { kind: "link", text: "the page", href: "https://example.com/a" },
      words(" or "),
      { kind: "link", text: "https://example.com/b", href: "https://example.com/b" },
      words("."),
    ]);
    expect(readInlines("[press](javascript:alert) [file](file:///etc/hosts)")).toEqual([
      words("press"),
      words(" "),
      words("file"),
    ]);
    expect(webAddress("opsifier://auth/done")).toBeNull();
    expect(webAddress("https://example.com/ x")).toBeNull();
  });

  it("reads a line of nothing but marks in no time", () => {
    const started = Date.now();
    readInlines("*a_`[".repeat(20_000));
    readInlines("**".repeat(40_000));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("an answer", () => {
  const kinds = (source: string) => readMarkdown(source).map((block) => block.kind);

  it("is read block after block", () => {
    expect(
      kinds(
        [
          "# Done",
          "",
          "The page follows.",
          "On two lines.",
          "",
          "- one",
          "- two",
          "",
          "```ts",
          "# not a title",
          "```",
          "> said",
          "",
          "---",
        ].join("\n"),
      ),
    ).toEqual(["heading", "paragraph", "list", "code", "quote", "rule"]);
  });

  it("keeps a code block as it was written, even left open", () => {
    expect(readMarkdown("```\n  a **b**\n\n  c")).toEqual([{ kind: "code", text: "  a **b**\n\n  c" }]);
  });

  it("keeps a list's numbers, its boxes and how far in each item is", () => {
    const [list] = readMarkdown("1. first\n   - [x] ticked\n   - [ ] not yet\n2) second\n   and its end");
    expect(list?.kind).toBe("list");
    const { items } = list as Extract<Block, { kind: "list" }>;
    expect(items.map(({ marker, depth, ticked }) => ({ marker, depth, ticked }))).toEqual([
      { marker: "1.", depth: 0, ticked: null },
      { marker: "•", depth: 1, ticked: true },
      { marker: "•", depth: 1, ticked: false },
      { marker: "2.", depth: 0, ticked: null },
    ]);
    expect(items[3]?.inlines.map((inline) => inline.text).join("")).toBe("second\nand its end");
  });

  it("reads a table, each row with as many cells as its header", () => {
    const [table] = readMarkdown("| File | Lines |\n|---|---:|\n| a.ts | 3 |\n| b.ts |");
    expect(table).toEqual({
      kind: "table",
      header: [[words("File")], [words("Lines")]],
      rows: [
        [[words("a.ts")], [words("3")]],
        [[words("b.ts")], []],
      ],
    });
  });

  it("stops at a few quotes inside each other", () => {
    expect(() => readMarkdown(`${">".repeat(500)} deep`)).not.toThrow();
  });
});
