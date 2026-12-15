import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkSqlFile, SqlFileRefused, sqlText } from "./sql-file";

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "opsifier-sql-"));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const fileOf = (data: string | Buffer): string => {
  const path = join(folder, "dump.sql");
  writeFileSync(path, data);
  return path;
};

const check = (data: string | Buffer) =>
  checkSqlFile(fileOf(data), "mysql", "app", ["app", "other"], undefined);

/** A file is read 64 KiB at a time. */
const READ_BYTES = 64 * 1024;

describe("reading a SQL file before it is imported", () => {
  it.each([-13, -9, -4, -1, 0])(
    "sees a change of database cut in two by a read, %i bytes in",
    async (shift) => {
      const padding = `-- ${"x".repeat(READ_BYTES + shift - 4)}\n`;
      await expect(check(`${padding}USE \`other\`;\n`)).rejects.toMatchObject({
        code: "sql_file_other_database",
        message: expect.stringContaining("Line 2 of this file switches to the database other"),
      });
    },
  );

  it("sees one on a last line that has no end", async () => {
    await expect(check("SELECT 1;\nUSE other;")).rejects.toBeInstanceOf(SqlFileRefused);
  });

  it("reads names as the client does", async () => {
    await expect(
      checkSqlFile(fileOf("USE `a``b`;\n"), "mysql", "app", ["app", "a`b"], undefined),
    ).rejects.toMatchObject({ message: expect.stringContaining("the database a`b,") });
    await expect(
      checkSqlFile(fileOf("USE `a``b`;\n"), "mysql", "a`b", ["a`b"], undefined),
    ).resolves.toBeDefined();
  });

  it("leaves a long line alone, and counts what the client will read", async () => {
    const row = `INSERT INTO blobs VALUES ('${"USE other;".repeat(50_000)}');\n`;
    expect(await check(gzipSync(row))).toMatchObject({ gzipped: true, bytes: row.length });
  });

  it("does not look for a change of database on Postgres, whose transaction cannot leave its own", async () => {
    await expect(
      checkSqlFile(fileOf("USE other;\n"), "postgres", "app", ["app", "other"], undefined),
    ).resolves.toBeDefined();
  });

  it("stops when it is told to", async () => {
    const stop = AbortSignal.abort(new Error("Stopped"));
    await expect(checkSqlFile(fileOf("SELECT 1;\n"), "postgres", "app", ["app"], stop)).rejects.toThrow();
  });
});

describe("the text a client is given", () => {
  const read = async (data: string | Buffer, gzipped = false): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of sqlText({ path: fileOf(data), gzipped })) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  it("is the file, without a byte order mark at its start", async () => {
    expect(await read("\u{feff}SELECT '\u{feff}';")).toBe("SELECT '\u{feff}';");
    expect(await read(gzipSync("SELECT 1;"), true)).toBe("SELECT 1;");
  });
});
