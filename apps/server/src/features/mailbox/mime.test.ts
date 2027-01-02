import { describe, expect, it } from "vitest";
import { addressesIn, readable, readHead, readMessage } from "./mime";

const message = (...lines: string[]): Buffer => Buffer.from(lines.join("\r\n"), "latin1");
const utf8 = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

describe("a header", () => {
  it.each([
    ["Plain words", "Plain words"],
    ["=?UTF-8?Q?Candidature_spontan=C3=A9e?=", "Candidature spontanée"],
    ["=?utf-8?B?TWVyY2kgw6AgdG91cw==?=", "Merci à tous"],
    ["=?iso-8859-1?q?=C9lodie?= Martin", "Élodie Martin"],
    // One letter, cut between two words.
    ["=?utf-8?Q?caf=C3?= =?utf-8?Q?=A9_noir?=", "café noir"],
    ["=?utf-8?Q?a?=\t=?iso-8859-1?Q?=E9?=", "aé"],
    [utf8("Déjà en clair"), "Déjà en clair"],
    ["=?nobody-knows?Q?still_read?=", "still read"],
    ["one\u0007two", "one two"],
  ])("reads %j", (raw, said) => {
    expect(readable(raw)).toBe(said);
  });
});

describe("addresses", () => {
  it("tells people from their names, groups and comments", () => {
    expect(
      addressesIn(
        'Anna <anna@example.com>, "Martin, Paul" <paul@example.com>, bare@example.com (at work), team: a@example.com, =?utf-8?Q?=C3=89lo?= <elo@example.com>;',
      ),
    ).toEqual([
      { name: "Anna", address: "anna@example.com" },
      { name: "Martin, Paul", address: "paul@example.com" },
      { name: "", address: "bare@example.com" },
      { name: "", address: "a@example.com" },
      { name: "Élo", address: "elo@example.com" },
    ]);
  });

  it.each([undefined, "", " , ;", "("])("finds nobody in %j", (raw) => {
    expect(addressesIn(raw)).toEqual([]);
  });

  it.each(['"never closed', "Anna <never@closed", "((((", "\\"])("comes to an end with %j", (raw) => {
    expect(addressesIn(raw).length).toBeLessThan(2);
  });
});

describe("a message", () => {
  it("is text when it says nothing of what it is", () => {
    const read = readMessage(
      message(
        "From: a@example.com",
        "To: b@example.com",
        "Subject: Hello",
        "",
        "First",
        ".",
        "https://example.com/go.",
      ),
    );

    expect(read).toMatchObject({
      from: { name: "", address: "a@example.com" },
      subject: "Hello",
      text: "First\n.\nhttps://example.com/go.",
      html: null,
      links: ["https://example.com/go"],
      files: [],
      cut: false,
    });
  });

  it("gives its text, its page, its links and its files", () => {
    const read = readMessage(
      message(
        "Subject: =?UTF-8?Q?Votre_demande?=",
        'Content-Type: multipart/mixed; boundary="outer"',
        "",
        "For those who can't read this",
        "--outer",
        "Content-Type: multipart/alternative;",
        ' boundary="in-ner"',
        "",
        "--in-ner",
        "Content-Type: text/plain; charset=iso-8859-1",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "D=E9j=E0 re=",
        "=E7u   ",
        "--in-ner",
        "Content-Type: text/html; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(
          "<p>Déjà <a href=\"https://example.com/?a=1&amp;b=2\">reçu</a> <a href='javascript:x'>no</a></p>",
        ).toString("base64"),
        "--in-ner--",
        "--outer",
        'Content-Type: application/pdf; name="cv.pdf"',
        "Content-Disposition: attachment; filename*0*=UTF-8''r%C3%A9; filename*1*=sum%C3%A9.pdf",
        "Content-Transfer-Encoding: base64",
        "",
        "JVBERi0=",
        "--outer",
        "Content-Type: text/plain",
        'Content-Disposition: attachment; filename="../../etc/notes.txt"',
        "",
        "kept apart",
        "--outer--",
        "after",
      ),
    );

    expect(read.subject).toBe("Votre demande");
    expect(read.text).toBe("Déjà reçu");
    expect(read.html).toContain("Déjà");
    expect(read.links).toEqual(["https://example.com/?a=1&b=2"]);
    expect(read.files.map(({ name, type, content }) => [name, type, content.toString()])).toEqual([
      ["résumé.pdf", "application/pdf", "%PDF-"],
      ["notes.txt", "text/plain", "kept apart"],
    ]);
  });

  it("is read as far as it goes when it was cut", () => {
    const read = readMessage(
      message("Content-Type: multipart/mixed; boundary=b", "", "--b", "", "here", "--b", "", "cut he"),
    );

    expect(read.text).toBe("here\n\ncut he");
  });

  it.each([
    ["nothing at all", ""],
    ["no header", "\r\nonly a body"],
    ["no body", "Subject: x"],
    ["a boundary that never comes", "Content-Type: multipart/mixed; boundary=b\r\n\r\nnothing"],
    ["a boundary that is empty", 'Content-Type: multipart/mixed; boundary=""\r\n\r\nnothing'],
    ["bytes that are no text", `Content-Type: text/plain; charset=utf-8\r\n\r\n\xff\xfe`],
  ])("is read with %s", (_, content) => {
    expect(() => readMessage(Buffer.from(content, "latin1"))).not.toThrow();
  });

  it("stops going down and through at some point", () => {
    let nested = "Content-Type: text/plain\r\n\r\nbottom";
    for (let depth = 0; depth < 50; depth += 1) {
      nested = `Content-Type: multipart/mixed; boundary=b${depth}\r\n\r\n--b${depth}\r\n${nested}\r\n--b${depth}--`;
    }
    expect(readMessage(Buffer.from(nested)).files).toHaveLength(1);

    const many = `Content-Type: multipart/mixed; boundary=b\r\n\r\n${"--b\r\nContent-Type: image/png\r\n\r\nx\r\n".repeat(5000)}--b--`;
    expect(readMessage(Buffer.from(many)).files.length).toBeLessThanOrEqual(200);
  });

  it("takes a message of the largest size in a moment", () => {
    const line = `${"=".repeat(3)}${'(<"'.repeat(20)}\r\n`;
    const body = line.repeat(Math.ceil((25 * 1024 * 1024) / line.length));
    const started = performance.now();
    const read = readMessage(
      Buffer.from(`Subject: big\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${body}`),
    );

    expect(read.cut).toBe(true);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("is told from its start alone in a list", () => {
    expect(
      readHead(
        message("From: A <a@example.com>", "To: b@example.com", "Subject: S", "", "x").subarray(0, 60),
      ),
    ).toEqual({
      from: { name: "A", address: "a@example.com" },
      to: [{ name: "", address: "b@example.com" }],
      subject: "S",
    });
  });
});
