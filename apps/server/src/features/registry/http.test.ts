import { describe, expect, it } from "vitest";
import { type HttpAnswer, HttpAnswerError, HttpAnswers } from "./http";

const LIMIT = 1024;

/** The answers a connection's bytes hold, given to the reader in pieces of this many. */
function read(text: string, pieceBytes = Number.POSITIVE_INFINITY, closes = true): HttpAnswer[] {
  const reader = new HttpAnswers(LIMIT);
  const bytes = Buffer.from(text);
  const answers: HttpAnswer[] = [];
  for (let at = 0; at < bytes.length; at += Math.min(pieceBytes, bytes.length)) {
    const answer = reader.push(bytes.subarray(at, at + Math.min(pieceBytes, bytes.length)));
    if (answer !== null) {
      answers.push(answer);
    }
  }
  const last = closes ? reader.end() : null;
  return last === null ? answers : [...answers, last];
}

const bodies = (answers: HttpAnswer[]) =>
  answers.map(({ status, body }) => `${status} ${body.toString("utf8")}`);

describe("reading what a registry answers", () => {
  const sized =
    'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 9\r\n\r\n{"a":"é"}'.replace(
      "9",
      String(Buffer.byteLength('{"a":"é"}')),
    );
  const chunked =
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWiki\r\nF;x=1\r\npedia in \r\n\r\nch\r\n0\r\n\r\n";

  it.each([1, 2, 3, 7, 64, Number.POSITIVE_INFINITY])("goes by its length, %s bytes at a time", (piece) => {
    expect(bodies(read(sized, piece, false))).toEqual(['200 {"a":"é"}']);
  });

  it.each([1, 2, 3, 7, 64, Number.POSITIVE_INFINITY])("joins its pieces, %s bytes at a time", (piece) => {
    expect(bodies(read(chunked, piece, false))).toEqual(["200 Wikipedia in \r\n\r\nch"]);
  });

  it("goes to the end of the connection when nothing else says where it ends", () => {
    const text = "HTTP/1.0 200 OK\r\n\r\nall of it";
    expect(read(text, 4, false)).toEqual([]);
    expect(bodies(read(text, 4))).toEqual(["200 all of it"]);
  });

  it("is over with its headers when it has nothing more to say", () => {
    const [accepted] = read("HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nX-Two:  words \r\n\r\n", 5, false);
    expect(accepted?.status).toBe(202);
    expect(accepted?.headers.get("x-two")).toBe("words");
    expect(accepted?.body).toHaveLength(0);
  });

  it("is cut off without an answer", () => {
    expect(read("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n{}")).toEqual([]);
    expect(read("HTTP/1.1 200")).toEqual([]);
    expect(read("")).toEqual([]);
  });

  it.each([
    ["something else entirely", "SSH-2.0-OpenSSH_9.9\r\n\r\n"],
    ["a status out of range", "HTTP/1.1 999 What\r\n\r\n"],
    ["a header without a name", "HTTP/1.1 200 OK\r\n: x\r\n\r\n"],
    ["a length that isn't one", "HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n"],
    ["pieces without a size", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n"],
    [
      "pieces longer than they say",
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nabc\r\n0\r\n\r\n",
    ],
    ["more than was ever asked for", `HTTP/1.1 200 OK\r\nContent-Length: ${LIMIT + 1}\r\n\r\n`],
    ["the same in pieces", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nffffffff\r\n"],
    ["the same until it closes", `HTTP/1.1 200 OK\r\n\r\n${"x".repeat(LIMIT + 1)}`],
    ["headers that never end", `HTTP/1.1 200 OK\r\nX: ${"x".repeat(40_000)}`],
  ])("refuses %s", (_about, text) => {
    expect(() => read(text)).toThrow(HttpAnswerError);
  });

  it("tells one answer from the next on the same connection", () => {
    const reader = new HttpAnswers(LIMIT);
    expect(bodies([reader.push(Buffer.from(sized))].flatMap((answer) => answer ?? []))).toHaveLength(1);
    expect(reader.push(Buffer.from(chunked.slice(0, 60)))).toBeNull();
    expect(reader.push(Buffer.from(chunked.slice(60)))?.body.toString()).toBe("Wikipedia in \r\n\r\nch");
    expect(reader.end()).toBeNull();
  });
});
