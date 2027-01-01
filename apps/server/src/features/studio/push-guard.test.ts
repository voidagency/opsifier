import { describe, expect, it } from "vitest";
import { openPush, problemOf, readPushHead, refusalReport } from "./push-guard";

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const NONE = "0".repeat(40);
const CAPABILITIES = "report-status-v2 side-band-64k object-format=sha1 agent=git/2.50.1";

const packet = (text: string) => `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`;
/** The start of a push, as git writes it: what it moves, then a flush, then the files. */
const push = (commands: string[], capabilities = CAPABILITIES) =>
  Buffer.concat([
    Buffer.from(
      `${commands.map((command, index) => packet(index === 0 ? `${command}\0 ${capabilities}` : command)).join("")}0000`,
    ),
    Buffer.from([0x50, 0x41, 0x43, 0x4b, 0xff, 0xfe, 0x00]),
  ]);
const streamOf = (bytes: Buffer, size: number) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += size) {
        controller.enqueue(new Uint8Array(bytes.subarray(at, at + size)));
      }
      controller.close();
    },
  });
const bytesOf = async (stream: ReadableStream<Uint8Array>) =>
  Buffer.from(await new Response(stream).arrayBuffer());

/** What git reads of an answer: the report of the push, and the lines said beside it. */
function heard(answer: Buffer): { report: string; said: string } {
  const bands = { 1: Buffer.alloc(0), 2: Buffer.alloc(0) };
  let at = 0;
  for (;;) {
    const length = Number.parseInt(answer.toString("latin1", at, at + 4), 16);
    if (length === 0) {
      return { report: bands[1].toString(), said: bands[2].toString() };
    }
    const band = answer[at + 4] as 1 | 2;
    bands[band] = Buffer.concat([bands[band], answer.subarray(at + 5, at + length)]);
    at += length;
  }
}

describe("the start of a push", () => {
  it("says what it moves, and what it takes away", () => {
    const head = readPushHead(
      push([
        `${NONE} ${NEW} refs/heads/studio/site`,
        `${OLD} ${NONE} refs/heads/old`,
        `${NONE} ${NEW} refs/tags/v1`,
      ]),
    );
    expect(head).toEqual({
      commands: [
        { ref: "refs/heads/studio/site", deletes: false },
        { ref: "refs/heads/old", deletes: true },
        { ref: "refs/tags/v1", deletes: false },
      ],
      capabilities: CAPABILITIES.split(" "),
    });
  });

  it("is waited for until its end has come, and is nothing but a push", () => {
    const whole = push([`${OLD} ${NEW} refs/heads/studio/site`]);
    for (const end of [0, 3, 4, 40, whole.indexOf("0000PACK") + 3]) {
      expect(readPushHead(whole.subarray(0, end)), String(end)).toBeNull();
    }
    expect(readPushHead(Buffer.from("0000"))).toEqual({ commands: [], capabilities: [] });
    expect(readPushHead(Buffer.from("PACK"))).toBe("unreadable");
    expect(readPushHead(Buffer.from("0001"))).toBe("unreadable");
    expect(readPushHead(Buffer.from(packet("something else")))).toBe("unreadable");
    expect(readPushHead(Buffer.from(packet(`push-cert\0${CAPABILITIES}\n`)))).toBe("signed");
  });

  it("may say that the copy it comes from is shallow", () => {
    expect(
      readPushHead(Buffer.from(`${packet(`shallow ${OLD}`)}${packet(`${OLD} ${NEW} refs/heads/a`)}0000`)),
    ).toMatchObject({ commands: [{ ref: "refs/heads/a", deletes: false }] });
  });
});

describe("a project that has a branch of its own", () => {
  const problem = (commands: string[], capabilities?: string) => {
    const head = readPushHead(push(commands, capabilities));
    return head === null || typeof head === "string" ? head : problemOf(head, "studio/site");
  };

  it("moves that branch, forward or anew", () => {
    expect(problem([`${NONE} ${NEW} refs/heads/studio/site`])).toBeNull();
    expect(problem([`${OLD} ${NEW} refs/heads/studio/site`])).toBeNull();
  });

  it("moves nothing else, not even beside it", () => {
    for (const ref of [
      "refs/heads/main",
      "refs/heads/studio/site2",
      "refs/heads/Studio/site",
      "refs/tags/studio/site",
      "refs/for/studio/site",
      "studio/site",
      "refs/heads/studio/site\u0301",
    ]) {
      expect(problem([`${OLD} ${NEW} ${ref}`]), ref).toBe("branch");
      expect(problem([`${OLD} ${NEW} refs/heads/studio/site`, `${OLD} ${NEW} ${ref}`]), ref).toBe("branch");
    }
    expect(problem([`${OLD} ${NONE} refs/heads/studio/site`])).toBe("deletion");
    expect(problem([`${OLD} ${NONE} refs/heads/studio/site`, `${OLD} ${NONE} refs/heads/main`])).toBe(
      "branch",
    );
  });

  it("gives its host no order beside the push, which could merge the branch", () => {
    const line = `${OLD} ${NEW} refs/heads/studio/site`;
    for (const start of [
      packet(`${line}\0 ${CAPABILITIES} push-options`),
      // A shallow copy says so first.
      packet(`shallow ${OLD}`) + packet(`${line}\0 ${CAPABILITIES} push-options`),
      // Git's server listens beside every line, and takes a name with a value for the name.
      packet(line) + packet(`${line}\0 ${CAPABILITIES} push-options`),
      packet(`${line}\0 ${CAPABILITIES} push-options=1`),
      packet(`${line}\0 ${CAPABILITIES}\0push-options`),
    ]) {
      const head = readPushHead(Buffer.from(`${start}0000`));
      expect(head !== null && typeof head !== "string" && problemOf(head, "studio/site"), start).toBe(
        "options",
      );
    }
  });
});

describe("a push the Studio passes on", () => {
  it("goes on whole, however it comes in pieces", async () => {
    const whole = push([`${OLD} ${NEW} refs/heads/studio/site`]);
    for (const size of [1, 7, 64, whole.length]) {
      const opened = await openPush(streamOf(whole, size), "studio/site");
      expect(opened.problem).toBeNull();
      expect((await bytesOf(opened.body)).equals(whole), String(size)).toBe(true);
    }
  });

  it("is read to its end when it goes no further, and never holds more than its start", async () => {
    let sent = 0;
    const files = 200;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(
          new Uint8Array(sent === 0 ? push([`${OLD} ${NEW} refs/heads/main`]) : Buffer.alloc(64 * 1024)),
        );
        sent += 1;
        if (sent === files) {
          controller.close();
        }
      },
    });
    const opened = await openPush(endless, "studio/site");
    expect(opened.problem).toBe("branch");
    expect(sent).toBeLessThan(5);
    await opened.drop();
    expect(sent).toBe(files);
  });

  it("is refused when its start never ends, or never comes", async () => {
    const lines = Buffer.from(
      Array.from({ length: 2000 }, (_, index) => packet(`${OLD} ${NEW} refs/heads/b${index}`)).join(""),
    );
    expect((await openPush(streamOf(lines, 4096), "studio/site")).problem).toBe("unreadable");
    expect((await openPush(null, "studio/site")).problem).toBe("unreadable");
  });
});

describe("the answer to a push that goes no further", () => {
  const head = (capabilities: string) => {
    const read = readPushHead(
      push([`${OLD} ${NEW} refs/heads/main`, `${NONE} ${NEW} refs/tags/v1`], capabilities),
    );
    if (read === null || typeof read === "string") {
      throw new Error("Not read");
    }
    return read;
  };

  it("tells git why, next to each thing it wanted to move, and once in a line of its own", () => {
    const answer = refusalReport(head(CAPABILITIES), "only studio/site", "Push studio/site.");
    expect(heard(answer ?? Buffer.alloc(0))).toEqual({
      report: `${packet("unpack ok\n")}${packet("ng refs/heads/main only studio/site\n")}${packet("ng refs/tags/v1 only studio/site\n")}0000`,
      said: "Push studio/site.\n",
    });
  });

  it("is the report alone for a git that hears nothing beside it, and nothing for one that asks for none", () => {
    expect(refusalReport(head("report-status"), "no", "said")?.toString()).toMatch(
      /^000eunpack ok\n.*0000$/s,
    );
    expect(refusalReport(head("agent=old"), "no", "said")).toBeNull();
  });
});
