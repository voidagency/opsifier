import type { ServiceLogLine } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { appendActionLog, applyLogEvent, emptyLiveLog, tailLines } from "./log-buffer";

const line = (seq: number, text = `line ${seq}`): ServiceLogLine => ({
  seq,
  stream: "stdout",
  line: text,
  at: null,
});

describe("live logs on a phone", () => {
  it("starts over from each snapshot, keeping the latest lines only", () => {
    const log = applyLogEvent(
      emptyLiveLog,
      { kind: "snapshot", feed: "f1", state: "streaming", lines: [line(1), line(2), line(3)] },
      2,
    );
    expect(log).toEqual({ feed: "f1", state: "streaming", lines: [line(2), line(3)] });
  });

  it("adds new lines, and drops those already shown or from another feed", () => {
    let log = applyLogEvent(emptyLiveLog, {
      kind: "snapshot",
      feed: "f1",
      state: "waiting",
      lines: [line(1)],
    });
    log = applyLogEvent(log, { kind: "lines", feed: "f1", lines: [line(1), line(2)] });
    log = applyLogEvent(log, { kind: "lines", feed: "old", lines: [line(9)] });
    expect(log.lines.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(log.state).toBe("streaming");
  });

  it("follows the feed's state", () => {
    const log = applyLogEvent(
      { feed: "f1", state: "streaming", lines: [] },
      { kind: "state", feed: "f1", state: "error" },
    );
    expect(log.state).toBe("error");
  });
});

describe("an action's log on a phone", () => {
  it("adds what the stream sends after the fetched log, once", () => {
    let log = { text: "one\ntwo", seq: 2 };
    log = appendActionLog(log, { seq: 2, line: "two" });
    log = appendActionLog(log, { seq: 3, line: "three" });
    expect(log).toEqual({ text: "one\ntwo\nthree", seq: 3 });
    expect(appendActionLog({ text: "", seq: 0 }, { seq: 1, line: "first" })).toEqual({
      text: "first",
      seq: 1,
    });
  });

  it("shows the end of a long log, and says so", () => {
    expect(tailLines("a\nb\nc\nd", 2)).toEqual({ text: "c\nd", cut: true });
    expect(tailLines("a\nb", 5)).toEqual({ text: "a\nb", cut: false });
  });
});
