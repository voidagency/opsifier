import { describe, expect, it } from "vitest";
import {
  describeOutsideLogCount,
  outsideLogCsv,
  outsideLogDoubts,
  outsideLogLimits,
  outsideLogPeriod,
} from "./outside-log-words";
import {
  type OutsideLogCount,
  type OutsideLogNumbers,
  outsideLogReason,
  outsideLogRequest,
} from "./outside-logs";

const asked = { from: "2027-01-01T00:00:00Z", until: "2027-01-03T00:00:00Z" };

describe("what can be asked of a log", () => {
  it("is some days, to the second and in UTC, with nothing else to say", () => {
    expect(outsideLogRequest.parse({ from: "2027-01-01T01:00:00.750+01:00", until: asked.until })).toEqual({
      from: "2027-01-01T00:00:00.000Z",
      until: "2027-01-03T00:00:00.000Z",
      dates: { first: "2027-01-01", last: "2027-01-02" },
      timeZone: "UTC",
      except: [],
      paths: [],
      agent: null,
      note: null,
    });
  });

  it.each([
    [{ until: "2027-01-01T00:00:00Z" }, "until: This has to come after the start"],
    [{ until: "2027-02-02T00:00:00Z" }, "until: At most 31 days"],
    [{ from: "yesterday" }, "from: Write a day like 2027-01-31, or a moment like 2027-01-31T08:00:00Z"],
    [{ from: "2027-02-30" }, "from: Write a day like 2027-01-31, or a moment like 2027-01-31T08:00:00Z"],
    [{ from: "2027-01-03", until: "2027-01-02" }, "until: This has to come after the start"],
    [{ from: "2027-01-01", until: "2027-02-01" }, "until: At most 31 days"],
    // A year of two digits, as a field for dates may hand it over.
    [{ from: "0026-12-31" }, "from: Write a day like 2027-01-31, or a moment like 2027-01-31T08:00:00Z"],
    [
      { from: "0026-12-31T08:00:00Z" },
      "from: Write a day like 2027-01-31, or a moment like 2027-01-31T08:00:00Z",
    ],
    [
      { except: [{ from: "0027-01-02T00:00:00Z", until: "2027-01-02T00:20:00Z" }] },
      "except.0.from: Write the year with its four digits",
    ],
    [{ timeZone: "Mars/Base" }, "timeZone: "],
    [
      { except: [{ from: "2027-01-02T00:20:00Z", until: "2027-01-02T00:00:00Z" }] },
      "except.0.until: This has to come after the start",
    ],
    [{ paths: ["/a?mail=x"] }, "paths.0: Leave out the ? and what follows it, which is never read"],
    [{ paths: ["/a*/b"] }, "paths.0: A * only goes at the end, after a /"],
    [{ paths: ["/a/*b"] }, "paths.0: A * only goes at the end, after a /"],
    [{ paths: ["/reset/Zm9v*"] }, "paths.0: A * only goes at the end, after a /"],
    [{ paths: ["news"] }, "paths.0: Must start with /"],
    [{ paths: ["/a", "/b", "/a"] }, "paths.2: This is there twice"],
    [{ agent: "a' b" }, "agent: Use letters, digits, spaces, dots, dashes, slashes and pluses"],
    [{ command: "cat /etc/passwd" }, ': Unrecognized key: "command"'],
  ])("is refused with the reason: %j", (part, problem) => {
    const { error } = outsideLogRequest.safeParse({ ...asked, ...part });
    expect(error?.issues.map(({ path, message }) => `${path.join(".")}: ${message}`)).toEqual([
      expect.stringContaining(problem),
    ]);
  });

  it.each(["Europe/Paris", "Antarctica/Troll", "America/Santiago", "UTC"])(
    "goes over a whole month in %s, be it one in which the clocks go back",
    (timeZone) => {
      for (const [from, until] of [
        ["2026-03-01", "2026-03-31"],
        ["2026-10-01", "2026-10-31"],
      ] as const) {
        expect(outsideLogRequest.parse({ from, until, timeZone }).dates).toEqual({
          first: from,
          last: until,
        });
      }
    },
  );

  it("has the codes of an address as browsers send them", () => {
    const { paths } = outsideLogRequest.parse({ ...asked, paths: ["/caf%c3%a9", "/%C3%89t%c3%a9/*", "/*"] });
    expect(paths).toEqual(["/caf%C3%A9", "/%C3%89t%C3%A9/*", "/*"]);
  });
});

type Day = OutsideLogNumbers["days"][number];
const numbers: OutsideLogNumbers = {
  lines: 1600,
  read: 1590,
  first: "2026-12-20T00:00:03.000Z",
  last: "2027-01-02T23:59:50.000Z",
  days: [
    {
      date: "2027-01-01",
      from: "2027-01-01T00:00:00.000Z",
      until: "2027-01-02T00:00:00.000Z",
      seen: 800,
      answers: { 200: 780, 404: 12 },
    },
    {
      date: "2027-01-02",
      from: "2027-01-02T00:00:00.000Z",
      until: "2027-01-03T00:00:00.000Z",
      seen: 740,
      answers: { 200: 740 },
    },
  ],
  paths: [{ path: "/news/*", days: [{ 200: 3 }, {}] }],
  missing: [{ path: "/=old", count: 9 }],
  others: 3,
};
const count: OutsideLogCount = {
  id: "a1",
  status: "counted",
  reason: null,
  params: {},
  from: "2027-01-01T00:00:00.000Z",
  until: "2027-01-03T00:00:00.000Z",
  dates: { first: "2027-01-01", last: "2027-01-02" },
  timeZone: "UTC",
  except: [],
  agent: null,
  paths: ["/news/*"],
  note: null,
  askedBy: "ada@example.com",
  at: "2027-01-03T08:00:00.000Z",
  endedAt: "2027-01-03T08:01:00.000Z",
  numbers,
};

describe("the days of a count", () => {
  const told = (from: string, until: string, timeZone = "Europe/Paris") =>
    outsideLogRequest.parse({ from, until, timeZone });

  it("are whole where that zone is, the last one included", () => {
    expect(told("2026-12-31", "2026-12-31")).toMatchObject({
      from: "2026-12-30T23:00:00.000Z",
      until: "2026-12-31T23:00:00.000Z",
      dates: { first: "2026-12-31", last: "2026-12-31" },
    });
    expect(told("2026-12-25", "2026-12-31", "UTC")).toMatchObject({
      from: "2026-12-25T00:00:00.000Z",
      until: "2027-01-01T00:00:00.000Z",
      dates: { first: "2026-12-25", last: "2026-12-31" },
    });
    // The same, written to the second.
    expect(told("2026-12-31T00:00:00+01:00", "2027-01-01T00:00:00+01:00").dates).toEqual({
      first: "2026-12-31",
      last: "2026-12-31",
    });
    // A day and a moment go together, and are then no whole days.
    expect(told("2026-12-31", "2026-12-31T08:00:00Z")).toMatchObject({
      from: "2026-12-30T23:00:00.000Z",
      until: "2026-12-31T08:00:00.000Z",
      dates: null,
    });
  });

  it("are told as days, or to the minute when they are not whole", () => {
    const words = (from: string, until: string, language: "en" | "fr" = "en") =>
      outsideLogPeriod(told(from, until), language);
    expect(words("2026-12-31", "2026-12-31")).toBe("31 December 2026");
    expect(words("2026-12-25", "2026-12-31")).toBe("from 25 December 2026 to 31 December 2026");
    expect(words("2026-12-25", "2026-12-31", "fr")).toBe("du 25 décembre 2026 au 31 décembre 2026");
    expect(words("2026-12-31T00:00:00Z", "2027-01-01T00:00:00Z")).toBe(
      "from 31 December 2026 at 01:00 to 1 January 2027 at 01:00",
    );
  });
});

describe("what a count leaves out", () => {
  it("is said, since its numbers don't tell", () => {
    expect(outsideLogLimits(count, "en")).toEqual([]);
    const part = {
      ...count,
      agent: "Googlebot",
      except: [{ from: "2027-01-01T10:00:00.000Z", until: "2027-01-01T10:05:00.000Z" }],
    };
    expect(outsideLogLimits(part, "en")).toEqual([
      "Only what calls itself “Googlebot”.",
      "Leaving out from 1 January 2027 at 10:00 to 1 January 2027 at 10:05.",
    ]);
    expect(outsideLogLimits(part, "fr")).toEqual([
      "Seulement ce qui se nomme « Googlebot ».",
      "Sans compter du 1er janvier 2027 à 10:00 au 1er janvier 2027 à 10:05.",
    ]);
  });
});

describe("what is said of a count", () => {
  it("is how many answers there were of each kind, or why nobody knows", () => {
    expect(describeOutsideLogCount(count, "en")).toBe("1,532 answers: 200 (1,520), 404 (12).");
    expect(describeOutsideLogCount(count, "fr")).toBe("1\u202f532 réponses : 200 (1\u202f520), 404 (12).");
    const failed = { ...count, status: "failed" as const, numbers: null };
    const said = (reason: OutsideLogCount["reason"], params: OutsideLogCount["params"] = {}) =>
      describeOutsideLogCount({ ...failed, reason, params }, "en");
    expect(said("command_failed", { exitCode: 2, minutes: 15 })).toBe(
      "Nothing was counted: the command that reads the log failed, with code 2.",
    );
    expect(said("command_failed", { exitCode: 124, minutes: 15 })).toBe(
      "Nothing was counted: reading the log was not over after 15 min.",
    );
    expect(said("not_a_log", { lines: 1200 })).toContain("(1,200)");
    for (const reason of outsideLogReason.options) {
      for (const language of ["en", "fr"] as const) {
        const told = describeOutsideLogCount(
          { ...failed, reason, params: { exitCode: 1, minutes: 5, lines: 3 } },
          language,
        );
        expect(told, reason).toMatch(/^(Nothing was counted:|Rien n'a été compté :) .{10,}\.$/);
        expect(told, reason).not.toMatch(/undefined|NaN/);
      }
    }
  });

  it("has no doubt about a log that goes over all of it", () => {
    expect(outsideLogDoubts(count, "en")).toEqual([]);
    // One asked for before its end is over has its last line when it was asked for.
    const early = { ...count, until: "2027-01-09T00:00:00.000Z", endedAt: "2027-01-03T00:30:00.000Z" };
    expect(outsideLogDoubts(early, "en")).toEqual([]);
  });

  it("never lets a small number pass for a good one", () => {
    const doubts = (part: Partial<OutsideLogNumbers>, language: "en" | "fr" = "en") =>
      outsideLogDoubts({ ...count, numbers: { ...numbers, ...part } }, language);
    expect(doubts({ first: "2027-01-01T09:15:00.000Z" })).toEqual([
      "The log only begins on 1 January 2027 at 09:15: what came before is missing from these numbers, if anybody came.",
    ]);
    expect(doubts({ last: "2027-01-02T12:00:00.000Z" })).toEqual([
      "Its last line is of 2 January 2027 at 12:00: what came after is missing from these numbers, if anybody came.",
    ]);
    expect(doubts({ read: 100 })).toEqual([
      "Only 100 of 1,600 lines are those of an access log that can be read.",
    ]);
    // A day before its first line, or after its last one, has been told of with that line.
    const [day, next] = numbers.days as [Day, Day];
    expect(doubts({ first: "2027-01-02T09:15:00.000Z", days: [{ ...day, seen: 0 }, next] })).toHaveLength(1);
    expect(doubts({ last: "2027-01-01T12:00:00.000Z", days: [day, { ...next, seen: 0 }] })).toHaveLength(1);
    const silent = numbers.days.map((day) => ({ ...day, seen: 0 }));
    expect(doubts({ days: silent }, "fr")).toEqual([
      "Aucune ligne le 1er janvier 2027 et le 2 janvier 2027 : ce morceau du journal manque, ou personne n'est venu.",
    ]);
  });

  it("goes in a table with one number a line, which a spreadsheet takes for text", () => {
    expect(outsideLogCsv(count).split("\r\n")).toEqual([
      "what,date,from,until,address,answer,count",
      '"all","2027-01-01","2027-01-01T00:00:00.000Z","2027-01-02T00:00:00.000Z","","200","780"',
      '"all","2027-01-01","2027-01-01T00:00:00.000Z","2027-01-02T00:00:00.000Z","","404","12"',
      '"all","2027-01-02","2027-01-02T00:00:00.000Z","2027-01-03T00:00:00.000Z","","200","740"',
      '"address","2027-01-01","2027-01-01T00:00:00.000Z","2027-01-02T00:00:00.000Z","/news/*","200","3"',
      '"missing","","2027-01-01T00:00:00.000Z","2027-01-03T00:00:00.000Z","/=old","404","9"',
      "",
    ]);
  });
});
