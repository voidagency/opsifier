import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bytesOf, deletionRules, takenNames } from "./names";

/** The rules as text, one a line, with a character for each byte. */
const rules = (...names: string[]): string[] =>
  deletionRules(names).toString("latin1").split("\0").slice(0, -1);

describe("a name as rsync writes it", () => {
  it.each([
    ["photo.jpg", "photo.jpg"],
    ["été/à moi.txt", "été/à moi.txt"],
    [String.raw`two\#012lines.txt`, "two\nlines.txt"],
    // A name that really has these characters in it.
    [String.raw`a\#134#012b`, String.raw`a\#012b`],
    [String.raw`back\slash`, String.raw`back\slash`],
  ])("reads %s", (written, name) => {
    expect(bytesOf(written)).toEqual(Buffer.from(name));
  });

  it("keeps the bytes of a name that is no text", () => {
    expect(bytesOf(String.raw`r\#351sum\#351.pdf`)).toEqual(Buffer.from("r\xe9sum\xe9.pdf", "latin1"));
  });
});

describe("the rules of a deletion", () => {
  it("name each file and folder from the top, up to a NUL", () => {
    expect(rules("old.jpg", "old folder/a.txt", "old folder/")).toEqual([
      "R /old.jpg",
      "R /old folder/a.txt",
      "R /old folder/",
    ]);
    expect(deletionRules([])).toHaveLength(0);
  });

  it("take what would be a pattern for the name it is", () => {
    expect(rules("a[1]*?.txt", String.raw`b\[2].txt`)).toEqual([
      String.raw`R /a\[1]\*\?.txt`,
      String.raw`R /b\\\[2].txt`,
    ]);
    // Alone, rsync reads a backslash as itself.
    expect(rules(String.raw`c\d.txt`)).toEqual([String.raw`R /c\d.txt`]);
  });

  it("have the bytes of the name, and not the way it is written", () => {
    expect(rules(String.raw`two\#012lines`, String.raw`r\#351sum\#351*`)).toEqual([
      "R /two\nlines",
      "R /r\xe9sum\xe9\\*",
    ]);
  });
});

describe("what is in the way", () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "opsifier-names-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("is a file or a link that has the name of what comes, wherever it leads", async () => {
    mkdirSync(join(folder, "2026"));
    writeFileSync(join(folder, "report"), "the only copy");
    symlinkSync("2026", join(folder, "images"));
    symlinkSync("nowhere", join(folder, "2026", "logo.png"));

    expect(
      await takenNames(folder, ["report/", "images/", "2026/logo.png", "2026/new.png", "other/"]),
    ).toEqual(["report/", "images/", "2026/logo.png"]);
  });

  it("is never a folder, whose files have their own say", async () => {
    mkdirSync(join(folder, "gallery"));

    expect(await takenNames(folder, ["gallery"])).toEqual([]);
  });

  it("is looked for among any number of names, in a folder that may not be there yet", async () => {
    const names = Array.from({ length: 500 }, (_, index) => `photo-${index}.jpg`);
    writeFileSync(join(folder, "photo-499.jpg"), "x");

    expect(await takenNames(folder, names)).toEqual(["photo-499.jpg"]);
    expect(await takenNames(join(folder, "missing"), names)).toEqual([]);
  });
});
