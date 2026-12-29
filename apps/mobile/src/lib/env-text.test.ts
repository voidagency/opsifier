import { parseEnvText } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { isEnvName, isEnvValue, removeEnv, setEnv } from "./env-text";

const text = '# the database\nDB_HOST=db\nDB_PORT=5432\n\nGREETING="  hello "\n';

describe("setting one variable", () => {
  it("changes its line and leaves the rest as it was written", () => {
    expect(setEnv(text, "DB_PORT", "6543")).toBe(
      '# the database\nDB_HOST=db\nDB_PORT=6543\n\nGREETING="  hello "\n',
    );
  });

  it("adds a new one at the end", () => {
    expect(setEnv(text, "MODE", "production")).toBe(`${text}MODE=production\n`);
    expect(setEnv("", "MODE", "production")).toBe("MODE=production\n");
    expect(setEnv("A=1", "B", "2")).toBe("A=1\nB=2\n");
  });

  it("changes the line that counts when a name is there twice", () => {
    expect(setEnv("A=1\nA=2", "A", "3")).toBe("A=1\nA=3");
  });

  it.each(["", "plain", "with = sign", " spaces around ", '"quoted"', '""', "a # b", "$(PROJECT_NAME)"])(
    "is read back as it was typed: %j",
    (value) => {
      expect(parseEnvText(setEnv("", "NAME", value))).toEqual([{ key: "NAME", value }]);
    },
  );
});

describe("removing one", () => {
  it("takes every line that sets it, and nothing else", () => {
    expect(removeEnv("A=1\n# A=0\nB=2\nA=3\n", "A")).toBe("# A=0\nB=2\n");
    expect(removeEnv(text, "NOT_THERE")).toBe(text);
  });
});

describe("what can be typed", () => {
  it("follows the panel's own rule for a name", () => {
    expect(["PORT", "_a", "my.name-1"].every(isEnvName)).toBe(true);
    expect(["", "1A", "A B", "A=B", "É"].some(isEnvName)).toBe(false);
  });

  it("refuses a line break in a value", () => {
    expect(isEnvValue("one line")).toBe(true);
    expect(isEnvValue("two\nlines")).toBe(false);
  });
});
