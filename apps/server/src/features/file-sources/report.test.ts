import { describe, expect, it } from "vitest";
import { TransferReport } from "./report";

/** What rsync 3.5 printed, comparing a folder with one of another server that lacks some of its files. */
const COMPARED = String.raw`skipping non-regular file "link-in"
skipping non-regular file "link-out"
.d..t...... 138 ./
>f+++++++++ 2 .htaccess
>f+++++++++ 1 two\#012lines.txt
.d..t...... 942 2024/
>f+++++++++ 9000 2024/photo-3.jpg
>f.st...... 12000 2024/photo-4.jpg
cd+++++++++ 36 dossier été/
>f+++++++++ 4 dossier été/fichier à moi.txt
cd+++++++++ 0 empty/
*deleting   0 vieux dossier/sous/old 3.txt
*deleting   0 vieux dossier/sous/old 2.txt
*deleting   0 vieux dossier/sous/old 1.txt
*deleting   0 vieux dossier/sous/
*deleting   0 vieux dossier/
rsync: [generator] opendir "/volume/ferme" failed: Permission denied (13)
*deleting   0 ferme/
*deleting   0 lien
*deleting   0 a\b.txt
IO error encountered -- skipping file deletion

Number of files: 49 (reg: 43, dir: 4, link: 2)
Number of created files: 6 (reg: 4, dir: 2)
Number of deleted files: 8 (reg: 4, dir: 3, link: 1)
Number of regular files transferred: 5
Total file size: 2460022 bytes
Total transferred file size: 21007 bytes
Literal data: 0 bytes
Matched data: 0 bytes
File list size: 873
File list generation time: 0.001 seconds
File list transfer time: 0.000 seconds
Total bytes sent: 76
Total bytes received: 915

sent 76 bytes  received 915 bytes  1982.00 bytes/sec
total size is 2460022  speedup is 2482.36 (DRY RUN)
rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1956) [generator=3.5.0]`;

function read(text: string): TransferReport {
  const report = new TransferReport({ here: "uploads", there: "old.example.com" });
  for (const line of text.split("\n")) {
    report.add(line);
  }
  return report;
}

describe("what rsync says", () => {
  it("gives the counts of a comparison", () => {
    expect(read(COMPARED).counts).toEqual({
      sourceFiles: 43,
      sourceBytes: 2460022,
      leftOut: 2,
      localFiles: 44,
      newFiles: 4,
      changedFiles: 1,
      copiedFiles: 5,
      copiedBytes: 21007,
      deletedFiles: 5,
    });
  });

  it("counts what is only here by itself, since the summary leaves it out when the other side is old", () => {
    const older = read(COMPARED.replace(/^Number of deleted files: .*\n/m, ""));

    expect(older.counts).toEqual(read(COMPARED).counts);
    expect(read(COMPARED).extraCount).toBe(8);
  });

  it("keeps the name of all that is only here, with the folders", () => {
    expect(read(COMPARED).extra).toEqual([
      "vieux dossier/sous/old 3.txt",
      "vieux dossier/sous/old 2.txt",
      "vieux dossier/sous/old 1.txt",
      "vieux dossier/sous/",
      "vieux dossier/",
      "ferme/",
      "lien",
      String.raw`a\b.txt`,
    ]);
  });

  it("stops keeping them when there are too many to be held, and goes on counting", () => {
    const many = read(
      Array.from({ length: 50_010 }, (_, index) => `*deleting   0 old/${index}.jpg`).join("\n"),
    );
    const long = read(
      Array.from({ length: 2500 }, (_, index) => `*deleting   0 ${"a".repeat(4000)}/${index}`).join("\n"),
    );

    expect([many.extra.length, many.extraCount]).toEqual([50_000, 50_010]);
    expect(long.extraCount).toBe(2500);
    expect(long.extra.length).toBeLessThan(2001);
  });

  it("tells what comes into a folder that is here from what comes with a new one", () => {
    const report = read(
      [
        ">f+++++++++ 1 a.txt",
        "cd+++++++++ 1 new/",
        ">f+++++++++ 1 new/b.txt",
        "cd+++++++++ 1 new/deeper/",
        ">f+++++++++ 1 new/deeper/c.txt",
        "cd+++++++++ 1 new-too/",
        ".d..t...... 1 old/",
        ">f+++++++++ 1 old/d.txt",
        ">f.st...... 1 old/changed.txt",
      ].join("\n"),
    );

    expect(report.arrivals).toEqual(["a.txt", "new/", "new-too/", "old/d.txt"]);
    expect(report.arrivalCount).toBe(4);
  });

  it("counts nothing when the summary can't tell what is new from what has changed", () => {
    expect(read(COMPARED.replace(/^Number of created files: .*\n/m, "")).counts).toBeNull();
  });

  it("names files and never folders, each with what is different about it", () => {
    expect(read(COMPARED).examples).toEqual([
      { change: "new", path: ".htaccess" },
      { change: "new", path: String.raw`two\#012lines.txt` },
      { change: "new", path: "2024/photo-3.jpg" },
      { change: "changed", path: "2024/photo-4.jpg" },
      { change: "new", path: "dossier été/fichier à moi.txt" },
      { change: "extra", path: "vieux dossier/sous/old 3.txt" },
      { change: "extra", path: "vieux dossier/sous/old 2.txt" },
      { change: "extra", path: "vieux dossier/sous/old 1.txt" },
      { change: "extra", path: "lien" },
      { change: "extra", path: String.raw`a\b.txt` },
    ]);
  });

  it("keeps ten names of each kind at most, and counts them all", () => {
    const names = Array.from({ length: 40 }, (_, index) => `>f+++++++++ 1 file-${index}.txt`);
    const report = read([...names, ">f.st...... 1 changed.txt", "Number of files: 41 (reg: 41)"].join("\n"));

    expect(report.examples.filter(({ change }) => change === "new")).toHaveLength(10);
    expect(report.examples.at(-1)).toEqual({ change: "changed", path: "changed.txt" });
  });

  it("says which side a problem is on, in words that need no knowledge of rsync", () => {
    const report = read(
      [
        'rsync: [generator] opendir "/volume/ferme" failed: Permission denied (13)',
        'rsync: [sender] send_files failed to open "/srv/files/private/key.pdf": Permission denied (13)',
        'rsync: [sender] opendir "/srv/files/closed" failed: Permission denied (13)',
        // Deleted there in the meantime, which is no problem: it is gone, and that is all there is to it.
        'file has vanished: "/srv/files/tmp/upload.part"',
      ].join("\n"),
    );

    expect(report.problems).toEqual([
      "uploads:ferme: Permission denied",
      "old.example.com:/srv/files/private/key.pdf: Permission denied",
      "old.example.com:/srv/files/closed: Permission denied",
    ]);
  });

  it("reads a line of any length at once, even one made to be hard to read", () => {
    const [problem = ""] = read(`rsync: ${'" (in '.repeat(10_000)}`).problems;

    expect(problem).toHaveLength(1000);
  });

  it("keeps the first problems and counts the others", () => {
    const report = read(
      Array.from(
        { length: 500 },
        (_, index) =>
          `rsync: [sender] send_files failed to open "/srv/files/${index}": Permission denied (13)`,
      ).join("\n"),
    );

    expect(report.problems).toHaveLength(20);
    expect(report.problemCount).toBe(500);
  });

  it("counts nothing until the summary has been said", () => {
    const [before = ""] = COMPARED.split("Number of regular files transferred");

    expect(read(before).counts).toBeNull();
    expect(read("").counts).toBeNull();
  });

  it("reads numbers of any size, and folders with no file in them", () => {
    const report = read(
      [
        "Number of files: 1204311 (reg: 1180000, dir: 24311)",
        "Number of created files: 0",
        "Number of deleted files: 0",
        "Number of regular files transferred: 0",
        "Total file size: 5497558138880 bytes",
        "Total transferred file size: 0 bytes",
      ].join("\n"),
    );

    expect(report.counts).toMatchObject({
      sourceFiles: 1180000,
      sourceBytes: 5497558138880,
      localFiles: 1180000,
      newFiles: 0,
      changedFiles: 0,
      deletedFiles: 0,
      leftOut: 0,
    });
  });
});
