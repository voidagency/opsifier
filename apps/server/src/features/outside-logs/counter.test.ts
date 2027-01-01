import { spawnSync } from "node:child_process";
import type { OutsideLogNumbers } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { type Asked, COUNTER, type Counted, countJob, daysOf, readCounted } from "./counter";

const asked = (changes: Partial<Asked> = {}): Asked => ({
  from: "2026-12-30T23:00:00.000Z",
  until: "2027-01-01T23:00:00.000Z",
  timeZone: "Europe/Paris",
  except: [],
  agent: null,
  paths: [],
  ...changes,
});

const line = (time: string, address: string, code: number, agent = "Mozilla/5.0") =>
  `203.0.113.7 - jean [${time}] "GET ${address} HTTP/2.0" ${code} 512 "https://shop.example/?q=robot" "${agent}"`;

/** What `awk` prints of a log, given what the program of the site gives it. */
function printed(log: readonly string[], about: Asked): string {
  const { marks, except, agent, path } = countJob("a-1", about, 60).values;
  const ran = spawnSync("awk", [COUNTER], {
    input: `${log.join("\n")}\n`,
    encoding: "utf8",
    timeout: 10_000,
    env: {
      PATH: process.env.PATH,
      LC_ALL: "C",
      MARKS: String(marks),
      EXCEPT: String(except ?? ""),
      AGENT: String(agent ?? ""),
      PATHS: [path ?? []].flat().join("\n"),
    },
  });
  expect([ran.error, ran.stderr]).toEqual([undefined, ""]);
  return ran.stdout;
}

const counted = (log: readonly string[], about = asked()): Counted => readCounted(printed(log, about), about);

function numbers(log: readonly string[], about = asked()): OutsideLogNumbers {
  const found = counted(log, about);
  expect(found).toMatchObject({ isWhole: true, rest: [] });
  if (found.numbers === null) {
    throw new Error("There are no numbers.");
  }
  return found.numbers;
}

const answers = (log: readonly string[], about?: Asked) => numbers(log, about).days.map((day) => day.answers);

describe("the days of a count", () => {
  const starts = (about: Partial<Asked>) =>
    daysOf(asked(about)).map((at) => new Date(at * 1000).toISOString());

  it("begin at midnight where the count is for, but for the ends that were asked for", () => {
    expect(starts({})).toEqual([
      "2026-12-30T23:00:00.000Z",
      "2026-12-31T23:00:00.000Z",
      "2027-01-01T23:00:00.000Z",
    ]);
    expect(
      starts({ from: "2026-12-31T08:30:00.000Z", until: "2027-01-01T00:00:01.000Z", timeZone: "UTC" }),
    ).toEqual(["2026-12-31T08:30:00.000Z", "2027-01-01T00:00:00.000Z", "2027-01-01T00:00:01.000Z"]);
    expect(starts({ from: "2026-12-31T08:30:00.000Z", until: "2026-12-31T08:31:00.000Z" })).toHaveLength(2);
  });

  it("are as long as the clocks make them", () => {
    const days = daysOf(
      asked({
        from: "2026-10-23T22:00:00.000Z",
        until: "2026-10-26T23:00:00.000Z",
        timeZone: "Europe/Paris",
      }),
    );
    expect(days.slice(1).map((end, index) => (end - (days[index] ?? 0)) / 3600)).toEqual([24, 25, 24]);
  });
});

describe("what is asked of the program", () => {
  it("is in words it can check, without those that there is nothing to say of", () => {
    expect(countJob("a-1", asked({ paths: ["/a", "/b/*"] }), 900)).toEqual({
      id: "a-1",
      step: "logs",
      seconds: 900,
      values: {
        from: "2026-12-30T23:00:00Z",
        until: "2027-01-01T23:00:00Z",
        marks: "1798671600 1798758000 1798844400",
        path: ["/a", "/b/*"],
      },
    });
    const { values } = countJob(
      "a-1",
      asked({
        agent: "Googlebot",
        except: [{ from: "2026-12-31T10:00:00.000Z", until: "2026-12-31T10:05:00.000Z" }],
      }),
      900,
    );
    expect(values).toMatchObject({ agent: "Googlebot", except: "1798711200 1798711500", path: [] });
  });
});

describe("what counts the lines of a log", () => {
  it("gives each day its answers, in whatever zone and whatever order they were written down", () => {
    const log = [
      line("01/Jan/2027:10:00:00 +0100", "/", 200),
      line("31/Dec/2026:00:00:00 +0100", "/", 200),
      line("30/Dec/2026:23:30:00 +0000", "/old", 404),
      line("31/Dec/2026:22:59:59 +0000", "/pay", 500),
      line("31/Dec/2026:18:00:00 -0500", "/", 301),
      // After, and before.
      line("02/Jan/2027:00:00:00 +0100", "/", 200),
      line("30/Dec/2026:23:59:59 +0100", "/", 200),
    ];
    const found = numbers(log);
    expect(found).toMatchObject({
      lines: 7,
      read: 7,
      first: "2026-12-30T22:59:59.000Z",
      last: "2027-01-01T23:00:00.000Z",
      missing: [{ path: "/old", count: 1 }],
      others: 0,
    });
    expect(found.days).toEqual([
      {
        date: "2026-12-31",
        from: "2026-12-30T23:00:00.000Z",
        until: "2026-12-31T23:00:00.000Z",
        seen: 3,
        answers: { 200: 1, 404: 1, 500: 1 },
      },
      {
        date: "2027-01-01",
        from: "2026-12-31T23:00:00.000Z",
        until: "2027-01-01T23:00:00.000Z",
        seen: 2,
        answers: { 200: 1, 301: 1 },
      },
    ]);
  });

  it("knows the zones that are half an hour away from the others", () => {
    // The first day begins at 23:00 in UTC: one line of each zone comes a second before, and one right then.
    const log = [
      line("31/Dec/2026:04:29:59 +0530", "/", 200),
      line("31/Dec/2026:04:30:00 +0530", "/", 201),
      line("30/Dec/2026:19:29:59 -0330", "/", 202),
      line("30/Dec/2026:19:30:00 -0330", "/", 203),
    ];
    expect(answers(log)).toEqual([{ 201: 1, 203: 1 }, {}]);
  });

  it("knows the 29th of February, and the last second of a year", () => {
    const about = asked({
      from: "2028-02-29T00:00:00.000Z",
      until: "2028-03-02T00:00:00.000Z",
      timeZone: "UTC",
    });
    const log = ["28/Feb/2028:23:59:59", "29/Feb/2028:00:00:00", "01/Mar/2028:00:00:00"];
    expect(
      answers(
        log.map((at) => line(`${at} +0000`, "/", 200)),
        about,
      ),
    ).toEqual([{ 200: 1 }, { 200: 1 }]);
    expect(numbers([line("31/Dec/2026:23:59:59 +0000", "/", 200)]).first).toBe("2026-12-31T23:59:59.000Z");
  });

  it("leaves out the moments it is told to, whose lines it has seen all the same", () => {
    const about = asked({
      except: [
        { from: "2026-12-31T10:00:00.000Z", until: "2026-12-31T10:05:00.000Z" },
        { from: "2026-12-31T12:00:00.000Z", until: "2026-12-31T13:00:00.000Z" },
      ],
    });
    const log = ["09:59:59", "10:00:00", "10:04:59", "10:05:00", "12:30:00"].map((at) =>
      line(`31/Dec/2026:${at} +0000`, "/", 503),
    );
    expect(numbers(log, about).days[0]).toMatchObject({ seen: 5, answers: { 503: 2 } });
  });

  it("counts addresses one by one, each as it was asked for, or all that begin so", () => {
    const about = asked({ paths: ["/", "/shop/*", "/a+b", "/nobody"] });
    const at = "31/Dec/2026:10:00:00 +0000";
    const found = numbers(
      [
        line(at, "/", 200),
        line(at, "/?page=2", 200),
        line(at, "/shop/one", 200),
        line(at, "/shop/two?x=/", 404),
        line(at, "/fr/shop/one", 200),
        line(at, "/shop", 200),
        line(at, "/a+b", 200),
        line(at, "/aab", 200),
        line(at, "https://www.shop.example/shop/one", 200),
        line(at, "https://www.shop.example", 200),
      ],
      about,
    );
    expect(found.paths).toEqual([
      { path: "/", days: [{ 200: 3 }, {}] },
      { path: "/shop/*", days: [{ 200: 2, 404: 1 }, {}] },
      { path: "/a+b", days: [{ 200: 1 }, {}] },
      { path: "/nobody", days: [{}, {}] },
    ]);
  });

  it("counts what one program asked for, by the name it gives and not by where it says it comes from", () => {
    const at = "31/Dec/2026:10:00:00 +0000";
    const robot = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
    const log = [line(at, "/", 200, robot), line(at, "/old", 404, robot), line(at, "/", 200, "robot")];
    expect(answers(log, asked({ agent: "googleBOT" }))[0]).toEqual({ 200: 1, 404: 1 });
    expect(counted(log, asked({ agent: "nobody" }))).toMatchObject({ named: 3 });
    // Its lines do say what came, even when all of them fall in a moment that is left out.
    const except = [{ from: "2026-12-31T09:00:00.000Z", until: "2026-12-31T11:00:00.000Z" }];
    expect(counted(log, asked({ agent: "googlebot", except }))).toMatchObject({ named: 3 });
    // A log in which nobody gives a name has no line about any.
    const bare = log.map((one) => one.replace(/ "https.*$/, ""));
    expect(counted(bare, asked({ agent: "googlebot" }))).toMatchObject({ named: 0 });
    expect(counted(bare).named).toBeNull();
  });

  it("names the addresses that were not found, those most asked for first", () => {
    const at = "31/Dec/2026:10:00:00 +0000";
    const log = [
      ...Array.from({ length: 40 }, (_, index) => line(at, `/gone-${String(index).padStart(2, "0")}`, 404)),
      line(at, "/gone-07?from=mail", 404),
      line(at, "/gone-07#part", 404),
      line(at, "/gone-39", 404),
      line(at, "/there", 200),
    ];
    const { missing, others } = numbers(log);
    expect(missing).toHaveLength(30);
    expect(missing.slice(0, 3)).toEqual([
      { path: "/gone-07", count: 3 },
      { path: "/gone-39", count: 2 },
      { path: "/gone-00", count: 1 },
    ]);
    expect(others).toBe(10);
  });

  it("counts those that were not found to the last, however many there are", () => {
    const log = Array.from({ length: 20_005 }, (_, index) =>
      line("31/Dec/2026:10:00:00 +0000", `/gone-${index}`, 404),
    );
    const all = ({ missing, others }: OutsideLogNumbers) =>
      missing.reduce((sum, { count }) => sum + count, others);
    expect(all(numbers([...log, ...log.slice(-2)]))).toBe(20_007);
    // And when there is no more room, each of them having been asked for more than once.
    const known = log.slice(0, 20_000);
    const found = numbers([...known, ...known, ...log.slice(20_000)]);
    expect([found.missing[0]?.count, all(found)]).toEqual([2, 40_005]);
  });

  it("names one that many ask for, even after a robot that tries all it can", () => {
    const at = "31/Dec/2026:10:00:00 +0000";
    const scan = Array.from({ length: 20_000 }, (_, index) => line(at, `/scan/${index}.php`, 404));
    const old = Array.from({ length: 50 }, () => line(at, "/old-catalogue", 404));
    const { missing, others } = numbers([...scan, ...old, ...scan.slice(0, 5)]);
    expect(missing[0]).toEqual({ path: "/old-catalogue", count: 50 });
    expect(missing.reduce((sum, { count }) => sum + count, others)).toBe(20_055);
  });

  it("says nothing of who came, nor of what opens something", () => {
    const at = "31/Dec/2026:10:00:00 +0000";
    const secret = "Zm9vYmFyMTIzNDU2Nzg5MGFiY2Rl";
    const log = [
      line(at, "/user/jean@mail.example/orders", 404),
      line(at, "/user/jean%40mail.example", 404),
      line(at, "/user/jean%2540mail.example", 404),
      line(at, `/reset/${secret}/now`, 404),
      line(at, `/search?q=jean&key=${secret}`, 404),
      line(at, "/caf\u00e9", 404),
      line(at, `/${"long-".repeat(50)}`, 404),
      // Long words are words, and the name of a file is only its name.
      line(at, "/conditionsgeneralesdutilisation", 404),
      line(at, "/static/4bd1b696-8ec333fee6d0a8f5.js", 404),
    ];
    const said = printed(log, asked());
    expect(said).not.toMatch(/jean|203\.0\.113|mail|Mozilla|shop\.example|Zm9v/);
    const missing = Object.fromEntries(
      (readCounted(said, asked()).numbers?.missing ?? []).map(({ path, count }) => [path, count]),
    );
    expect(missing).toEqual({
      "/user/*/orders": 1,
      "/user/*": 2,
      "/reset/*/now": 1,
      "/search": 1,
      "/caf**": 1,
      [`/${"long-".repeat(50).slice(0, 199)}*`]: 1,
      "/conditionsgeneralesdutilisation": 1,
      "/static/4bd1b696-8ec333fee6d0a8f5.js": 1,
    });
  });

  it.each([
    // A link that opens an account, whose key has a dash or an underscore in it as often as not.
    [
      "/fr/user/reset/12/1798700000/mF3_9aXkQ2vL7-pWzR4tYc8BnE6uJ5sHd1gOiKqT0wA/login",
      "/fr/user/reset/12/1798700000/*/login",
    ],
    ["/reset/550e8400-e29b-41d4-a716-446655440000", "/reset/*"],
    ["/share/Vx2kQ9_bT7mZ4-LpR8nW3c", "/share/*"],
    ["/confirm/q%2BZ8bK3nV%2F5rT1xW9mY6cL4pD7sG2hJ0fQkE%3D", "/confirm/*"],
    ["/files/9f86d081884c7d659a2feaa0c55ad015.pdf", "/files/*.pdf"],
    // What somebody typed, in an address that was badly written.
    ["/contact%3Fname=Jean%20Dupont&phone=0612345678", "/contact"],
    ["/contact%253Fname%3DJean", "/contact"],
    ["/contact&name=Jean%20Dupont&phone=0612345678", "/contact&name=*"],
    ["/contact&name%3dJean/sent", "/contact&name=*/sent"],
    ["/cart;jsessionid=8A4F2C", "/cart;jsessionid=*"],
  ])("keeps to itself what opens something, or was typed: %s", (path, said) => {
    const { missing } = numbers([line("31/Dec/2026:10:00:00 +0000", path, 404)]);
    expect(missing).toEqual([{ path: said, count: 1 }]);
  });

  it.each([
    "/files/2026-01/Rapport-Annuel-2026-Version-Finale.pdf",
    "/files/2026-01/CP-ResultatsT3-2026-VF.pdf",
    "/files/IMG-20260101-WA0001-Version-finale.jpg",
    "/Rapport%20Annuel%202026%20Version%20Finale.pdf",
    "/uploads/Guide-Utilisateur-V2-FR-1024x768.png",
    "/static/chunks/pages/products-9a8b7c6d5e4f3a2b.js",
    "/products/phone-s23-ultra-5g-256gb-8gb-ram",
    "/fr/%C3%89v%C3%A9nements2026VF-programme",
    "/ar/%D8%A7%D8%AA%D8%B5%D9%84-%D8%A8%D9%86%D8%A7",
  ])("names a page or a file as somebody called it: %s", (path) => {
    const { missing } = numbers([line("31/Dec/2026:10:00:00 +0000", path, 404)]);
    expect(missing).toEqual([{ path, count: 1 }]);
  });

  it("reads a line whose quotes hold others, as Apache writes them", () => {
    const at = "31/Dec/2026:10:00:00 +0000";
    const lines = [
      `203.0.113.7 - - [${at}] "GET /foo\\" 200 x HTTP/1.1" 404 196 "-" "Googlebot"`,
      `203.0.113.7 - - [${at}] "GET / HTTP/1.1" 200 5 "a \\"quoted\\" word" "Googlebot"`,
      `203.0.113.7 - - [${at}] "GET / HTTP/1.1" 301 5 "ends with \\\\" "Googlebot"`,
    ];
    const found = numbers(lines, asked({ agent: "googlebot" }));
    expect(found.days[0]?.answers).toEqual({ 200: 1, 301: 1, 404: 1 });
    expect(found.missing).toEqual([{ path: "/foo%22", count: 1 }]);
  });

  it("tells the lines of an access log from all the others", () => {
    const at = "31/Dec/2026:10:00:00 +0000";
    const log = [
      "",
      "2026/12/31 10:00:00 [error] 7#7: *1 open() failed, client: 203.0.113.7",
      `203.0.113.7 - - [31/Foo/2026:10:00:00 +0000] "GET / HTTP/1.1" 200 1`,
      `203.0.113.7 - - [${at}] "GET / HTTP/1.1" 999 1`,
      // No address at all, and one that is not of this site.
      `203.0.113.7 - - [${at}] "\\x16\\x03\\x01" 400 0 "-" "-"`,
      `203.0.113.7 - - [${at}] "CONNECT other.example:443 HTTP/1.1" 405 0 "-" "-"`,
      // What a log puts before and after the usual.
      `www.shop.example:443 203.0.113.7 - - [${at}] "GET / HTTP/1.1" 200 1 "-" "-" "10.0.0.1" 0.004`,
      `web-1  | 203.0.113.7 - - [${at}] "GET / HTTP/1.1" 200 1`,
    ];
    const found = numbers(log);
    expect([found.lines, found.read]).toEqual([8, 4]);
    expect(found.days[0]).toMatchObject({ seen: 4, answers: { 200: 2, 400: 1, 405: 1 } });
    expect(counted(log.slice(0, 3))).toMatchObject({ isWhole: true, numbers: null, lines: 3, read: 0 });
    expect(counted([])).toMatchObject({ isWhole: true, numbers: null, read: 0 });
  });
});

describe("what comes back of a count", () => {
  const WHOLE =
    "lines 3\nread 3\nfirst 1798671600\nlast 1798671700\nday 1 3 200:2 404:1\nday 2 0\npath 1 1 200:2\nmissing 1 /old\nothers 0\nend\n";
  const about = asked({ paths: ["/"] });
  const read = (output: string) => readCounted(output, about);

  it("is read as it is, when it is whole", () => {
    const { numbers: found, rest } = read(WHOLE);
    expect(rest).toEqual([]);
    expect(found?.days.map((day) => [day.seen, day.answers])).toEqual([
      [3, { 200: 2, 404: 1 }],
      [0, {}],
    ]);
    expect(found?.paths).toEqual([{ path: "/", days: [{ 200: 2 }, {}] }]);
  });

  it("is nothing when its beginning or its end is not there", () => {
    expect(read(WHOLE.replace("end\n", ""))).toMatchObject({ isWhole: false });
    for (const gone of [
      "lines 3\n",
      "first 1798671600\n",
      "day 1 3 200:2 404:1\n",
      "day 2 0\n",
      "others 0\n",
    ]) {
      expect(read(WHOLE.replace(gone, "")).numbers, gone).toBeNull();
    }
  });

  it("is nothing either when a server makes it up, and never more than it says", () => {
    for (const [from, to] of [
      ["lines 3", "lines -3"],
      ["lines 3", "lines 1e99"],
      ["lines 3", "lines 99999999999999"],
      ["read 3", "read 3 4"],
      ["first 1798671600", "first 99999999999999"],
      ["day 2 0", "day 3 0"],
      ["day 2 0", "day 2 0 200:x"],
      ["day 2 0", "day 2 0 999:1"],
    ]) {
      const made = read(WHOLE.replace(from ?? "", to ?? ""));
      expect([made.numbers, made.rest], to).toEqual([null, [to]]);
    }
    for (const more of [
      "path 2 1 200:1",
      "path 1 3 200:1",
      "missing 1 old",
      "missing 1 /a b",
      "<b>hello</b>",
    ]) {
      const made = read(`${more}\n${WHOLE}`);
      expect(made.rest, more).toEqual([more]);
      expect(made.numbers, more).toEqual(read(WHOLE).numbers);
    }
    const many = Array.from({ length: 500 }, (_, index) => `missing 1 /x${index}\n`).join("");
    expect(read(many + WHOLE).numbers?.missing).toHaveLength(30);
  });
});
