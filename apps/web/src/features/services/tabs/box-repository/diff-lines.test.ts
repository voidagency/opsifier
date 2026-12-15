import { describe, expect, it } from "vitest";
import { readDiff } from "./diff-lines";

describe("the lines of a diff", () => {
  it("says what each line is, without what the page says already", () => {
    const text = [
      "diff --git a/composer.lock b/composer.lock",
      "index 1111111..2222222 100644",
      "--- a/composer.lock",
      "+++ b/composer.lock",
      "@@ -1,3 +1,3 @@",
      " {",
      '-  "version": "3.1.0"',
      '+  "version": "3.2.0"',
      " }",
      "\\ No newline at end of file",
      "",
    ].join("\n");

    expect(readDiff(text)).toEqual([
      { kind: "place", text: "@@ -1,3 +1,3 @@" },
      { kind: "context", text: " {" },
      { kind: "removed", text: '-  "version": "3.1.0"' },
      { kind: "added", text: '+  "version": "3.2.0"' },
      { kind: "context", text: " }" },
      { kind: "note", text: "\\ No newline at end of file" },
    ]);
  });

  it("keeps a removed line that looks like a header", () => {
    const text = "--- a/notes.md\n+++ b/notes.md\n@@ -1,2 +1,2 @@\n--- old rule\n+++ new rule\n";
    expect(readDiff(text).map(({ kind }) => kind)).toEqual(["place", "removed", "added"]);
  });

  it("keeps what the header says of the file itself", () => {
    const text = "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n";
    expect(readDiff(text)).toEqual([
      { kind: "note", text: "old mode 100644" },
      { kind: "note", text: "new mode 100755" },
    ]);
  });

  it("has nothing to say of an empty diff", () => {
    expect(readDiff("")).toEqual([]);
    expect(readDiff("diff --git a/a b/a\nindex 1111111..2222222 100644\n")).toEqual([]);
  });

  it("keeps an empty line of the file as one", () => {
    expect(readDiff("@@ -1 +1,2 @@\n first\n+\n")).toEqual([
      { kind: "place", text: "@@ -1 +1,2 @@" },
      { kind: "context", text: " first" },
      { kind: "added", text: "+" },
    ]);
  });
});
