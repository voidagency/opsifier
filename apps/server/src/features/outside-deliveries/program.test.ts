import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Asked, countJob, readCounted } from "../outside-logs/counter";
import { digestOf, programText, type Steps } from "./program";
import { Elsewhere } from "./testing";

/** What the program asks, and what it is told: one answer after the other, then that there is nothing to do. */
interface Question {
  digest: string;
  known: string;
  code: string;
  said: string;
  key: string | undefined;
}

// Real programs run in these, dozens of them at times, which takes a while on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

let panel: Server;
let there: Elsewhere;
let asked: Question[];
let answers: Array<string | number | ((question: Question) => string | number)>;

const STEPS: Steps = {
  current: "cat version",
  prepare: "echo a copy first\necho /backups/one.sql.gz",
  deliver: 'echo "$VERSION" >version\necho "$PREVIOUS then $VERSION, with $SAVED"',
  back: null,
  logs: null,
};

const url = () => `http://127.0.0.1:${(panel.address() as AddressInfo).port}`;
const program = (steps: Partial<Steps> = {}, versions = "1.*") =>
  programText({
    name: "Shop",
    host: "www.shop.example",
    panelUrl: url(),
    steps: { ...STEPS, ...steps },
    versions,
    at: new Date("2026-12-31T21:40:00Z"),
  });
/** What the panel hands over: every step that comes with a new version is told which one, and which one runs. */
const job = (id: string, step: string, { seconds = "20", ...values }: Record<string, string> = {}) =>
  [
    `do ${id}`,
    `step ${step}`,
    `seconds ${seconds}`,
    ...Object.entries(step === "current" ? values : { version: "1.1", previous: "1.0", ...values }).map(
      ([name, value]) => `${name} ${value}`,
    ),
    "",
  ].join("\n");
const told = () => asked.slice(1).map(({ known, code, said }) => [known, code, said.trim()]);

async function question(request: IncomingMessage): Promise<Question> {
  const { searchParams } = new URL(request.url ?? "/", url());
  return {
    digest: searchParams.get("digest") ?? "",
    known: searchParams.get("known") ?? "",
    code: searchParams.get("code") ?? "",
    said: await text(request),
    key: request.headers.authorization,
  };
}

/** What a server may have for `sh`. */
const shells = ["/bin/dash", "/bin/bash"].filter((shell) => existsSync(shell));

describe.each(shells)("the program on the site's own server, with %s", (shell) => {
  beforeEach(async () => {
    asked = [];
    answers = [];
    panel = createServer(async (request, response) => {
      const one = await question(request);
      asked.push(one);
      const next = answers.shift() ?? "rest\n";
      const answer = typeof next === "function" ? next(one) : next;
      response.statusCode = typeof answer === "number" ? answer : 200;
      response.end(typeof answer === "number" ? "" : answer);
    });
    await new Promise<void>((resolve) => panel.listen(0, "127.0.0.1", resolve));
    there = new Elsewhere(shell);
    there.write("version", "1.0\n");
  });

  afterEach(async () => {
    there.remove();
    await new Promise((resolve) => panel.close(resolve));
  });

  it("says which program it is and whose, and leaves when there is nothing to do", async () => {
    const written = program();
    there.install(written, "k3y");
    expect(await there.run()).toEqual({ exitCode: 0, said: "" });
    expect(asked).toEqual([{ digest: digestOf(written), known: "", code: "", said: "", key: "Bearer k3y" }]);
  });

  it("does what it is asked, one step after the other, and says how each ended", async () => {
    there.install(program(), "k3y");
    answers = [
      job("a-1", "current"),
      "wait\n",
      job("a-2", "prepare"),
      job("a-3", "deliver", { version: "1.1", previous: "1.0", saved: "/backups/one.sql.gz" }),
      job("a-4", "current"),
    ];
    expect((await there.run()).exitCode).toBe(0);
    expect(told()).toEqual([
      ["a-1", "0", "1.0"],
      ["a-1", "", ""],
      ["a-2", "0", "a copy first\n/backups/one.sql.gz"],
      ["a-3", "0", "1.0 then 1.1, with /backups/one.sql.gz"],
      ["a-4", "0", "1.1"],
    ]);
    expect(there.read("version")).toBe("1.1\n");
    expect(there.read("state/ran")).toBe("1.0\n1.1\n");
  });

  it("puts nothing online but the versions it was written for", async () => {
    there.install(program(), "k3y");
    answers = [
      job("a-1", "deliver", { version: "2.0", previous: "1.0" }),
      job("a-2", "back", { version: "0.9", previous: "1.0" }),
      job("a-3", "sell", { version: "1.1" }),
    ];
    await there.run();
    expect(told()).toEqual([
      ["a-1", "64", "Refused: 2.0 is not a version that may be put online here."],
      ["a-2", "64", "Refused: 0.9 never ran here."],
      ["a-3", "64", "There is no such step here, or no room to write it down."],
    ]);
    expect(there.read("version")).toBe("1.0\n");
  });

  it("goes back to a version that ran there, whatever it is called", async () => {
    there.write("version", "by-hand\n");
    const put = 'echo "$VERSION" >version';
    there.install(program({ deliver: put, back: put }), "k3y");
    answers = [
      job("a-1", "current"),
      job("a-2", "deliver", { version: "1.1", previous: "by-hand" }),
      job("a-3", "back", { version: "by-hand", previous: "1.1" }),
    ];
    await there.run();
    expect(told().map(([, code]) => code)).toEqual(["0", "0", "0"]);
    expect(there.read("version")).toBe("by-hand\n");
  });

  it("takes no name from the panel that it has not seen itself", async () => {
    there.install(program({ prepare: 'echo "$PREVIOUS.sql"', back: 'cp "$SAVED" version' }, "2.*"), "k3y");
    const values = { version: "2.0", previous: "1.0" };
    answers = [
      job("a-1", "prepare", values),
      job("a-2", "current"),
      job("a-3", "prepare", values),
      job("a-4", "deliver", { ...values, saved: "/etc/hostname" }),
      job("a-5", "back", { version: "1.0", previous: "2.0", saved: "/etc/hostname" }),
      job("a-6", "back", { version: "1.0", previous: "0.9", saved: "1.0.sql" }),
    ];
    await there.run();
    expect(told()).toEqual([
      ["a-1", "64", "Refused: 1.0 never ran here."],
      ["a-2", "0", "1.0"],
      ["a-3", "0", "1.0.sql"],
      ["a-4", "64", "Refused: /etc/hostname was not saved here."],
      ["a-5", "64", "Refused: /etc/hostname was not saved here."],
      ["a-6", "64", "Refused: 0.9 never ran here."],
    ]);
    expect(there.read("version")).toBe("1.0\n");
    expect(there.read("state/saves")).toBe("1.0.sql\n");
  });

  it("reads the last line that says something, as the panel does", async () => {
    const steps = { current: "echo so far\necho '  by-hand '\necho\necho '  '", back: "echo back" };
    there.install(program(steps), "k3y");
    answers = [job("a-1", "current"), job("a-2", "back", { version: "by-hand", previous: "1.0" })];
    await there.run();
    expect(told().map(([, code]) => code)).toEqual(["0", "0"]);
    expect(there.read("state/ran")).toBe("by-hand\n");
  });

  it("stops at the first command that fails, and at an unknown variable", async () => {
    there.install(program({ prepare: "echo one\nfalse\necho two", deliver: 'echo "$NOBODY"' }), "k3y");
    answers = [job("a-1", "prepare"), job("a-2", "deliver", { version: "1.1", previous: "1.0" })];
    await there.run();
    expect(told()[0]).toEqual(["a-1", "1", "one"]);
    expect(told()[1]?.[1]).not.toBe("0");
    expect(told()[1]?.[2]).toContain("NOBODY");
  });

  it.each([
    ["the command it is at", ""],
    ["what it left behind, while the command it is at ends at once", "sleep 60"],
  ])("ends a step that takes too long with all that it started, even %s", async (_, last) => {
    // The way back begins as soon as this is told: nothing of it may still be at work by then.
    const deaf = "perl -e '$SIG{TERM} = q(IGNORE); sleep 3; open my $f, q(>), q(late); print $f 1.1'";
    const commands = last === "" ? deaf : `${deaf} &\n${last}`;
    there.install(program({ deliver: `echo begun\n${commands}\necho done` }), "k3y");
    answers = [job("a-1", "deliver", { seconds: "1", saved: "" })];
    const before = Date.now();
    await there.run();
    expect(told()).toEqual([["a-1", "124", expect.stringMatching(/^begun/)]]);
    expect(told()[0]?.[2]).not.toContain("done");
    await new Promise((resolve) => setTimeout(resolve, before + 4500 - Date.now()));
    expect(there.read("late")).toBeNull();
  });

  it("has a step whose own command was ended for its hunger say so, and not that its time was up", async () => {
    there.install(program({ prepare: "kill -9 $$" }), "k3y");
    answers = [job("a-1", "prepare")];
    await there.run();
    expect(told()[0]?.[1]).toBe("137");
  });

  it("gives the steps no input to swallow, and leaves what is written in them as it is", async () => {
    const odd = `read -r line || echo "no input"
printf '%s\\n' '$HOME "quoted" \\back \`ticks\`' "it's"
cat <<'INNER'
an inner $document
INNER`;
    there.install(program({ prepare: odd }), "k3y");
    answers = [job("a-1", "prepare")];
    await there.run();
    expect(told()[0]).toEqual([
      "a-1",
      "0",
      `no input\n$HOME "quoted" \\back \`ticks\`\nit's\nan inner $document`,
    ]);
  });

  it("keeps its own files to itself, and leaves those the steps make as open as this account makes them", async () => {
    const rights = (name: string) => statSync(join(there.folder, name)).mode & 0o777;
    there.install(program({ deliver: 'echo "$VERSION" >page' }), "k3y");
    answers = [job("a-1", "deliver", { version: "1.1", previous: "1.0" })];
    expect((await there.run()).exitCode).toBe(0);
    there.write("mine", "");
    expect(rights("page")).toBe(rights("mine"));
    expect(rights("state")).toBe(0o700);
    const own = ["all", "commands", "known", "lock", "result"].map((name) => rights(`state/${name}`));
    expect(own).toEqual(Array(5).fill(0o600));
  });

  it("reads what a step says, and nothing of what one before left talking", async () => {
    const waits = (seconds: number) => `select undef, undef, undef, ${seconds};`;
    const talks = `perl -e '$| = 1; ${waits(0.5)} for (1 .. 100) { print qq(still here\\n); ${waits(0.01)} }' &`;
    const deliver = `echo "$VERSION" >version\nperl -e '${waits(1)}'`;
    there.install(program({ prepare: `${talks}\necho copy`, deliver }), "k3y");
    answers = [job("a-1", "prepare"), job("a-2", "deliver", { saved: "copy" }), job("a-3", "current")];
    await there.run();
    expect(told().slice(1)).toEqual([
      ["a-2", "0", ""],
      ["a-3", "0", "1.1"],
    ]);
  });

  it("leaves the files of the steps alone, whatever they are called", async () => {
    const steps = {
      prepare: "for name in saved result known doing all; do cp version $name; done\necho saved",
      deliver: 'echo "$VERSION" >version',
      back: 'cat "$SAVED" result known doing all >version',
    };
    there.install(program(steps), "k3y");
    answers = [
      job("a-1", "current"),
      job("a-2", "prepare"),
      job("a-3", "deliver", { saved: "saved" }),
      job("a-4", "back", { version: "1.0", previous: "1.1", saved: "saved" }),
    ];
    await there.run();
    expect(told().map(([, code]) => code)).toEqual(["0", "0", "0", "0"]);
    expect(there.read("version")).toBe("1.0\n".repeat(5));
  });

  it("stops a step at a value that it was not given", async () => {
    there.install(program({ prepare: 'echo "[$VERSION]" "[$SAVED]"', current: 'echo "$PREVIOUS"' }), "k3y");
    answers = [job("a-1", "prepare"), job("a-2", "current")];
    await there.run();
    expect(told().map(([, code]) => code === "0")).toEqual([false, false]);
    expect(told().map(([, , said]) => said)).toEqual([
      expect.stringContaining("SAVED"),
      expect.stringContaining("PREVIOUS"),
    ]);
  });

  it("tells how a step ended even when there is no room left to write it down", async () => {
    // A folder that stands where the file should go is as good as a full disk.
    there.install(program({ prepare: "echo no space\nmkdir state/result\nexit 3" }), "k3y");
    const noRoom = "There is no room left on the disk of this server.\nno space";
    answers = [job("a-1", "prepare"), 503, job("a-2", "current")];
    await there.run();
    expect(told()).toEqual([
      ["a-1", "3", noRoom],
      ["a-1", "3", noRoom],
      ["a-2", "73", "There is no room to write down what to do. Nothing of it was begun."],
    ]);
  });

  it("begins nothing that it could not come back from, when it can't write down what it would need for that", async () => {
    // Going back is refused to what isn't written down there.
    const nowhere = "mkdir -p state/saves state/ran";
    there.install(program({ prepare: `${nowhere}\necho copy`, current: `${nowhere}\ncat version` }), "k3y");
    answers = [job("a-1", "prepare"), job("a-2", "current")];
    await there.run();
    expect(told()).toEqual([
      ["a-1", "73", "There is no room to write down what it saved."],
      // One that may be put online may come back as well, and doesn't have to be written down.
      ["a-2", "0", "1.0"],
    ]);
    asked = [];
    there.write("version", "0.9\n");
    answers = [job("a-3", "current")];
    await there.run();
    expect(told()).toEqual([["a-3", "73", "There is no room to write down which version runs."]]);
  });

  it("still says so in the next minute, when it could not write down how the step ended", async () => {
    there.install(program({ prepare: "mkdir state/result\nexit 3" }), "k3y");
    answers = [job("a-1", "prepare"), ...Array(120).fill(503)];
    expect((await there.run()).exitCode).toBe(1);
    asked = [];
    await there.run();
    expect(asked).toMatchObject([{ known: "a-1", code: "255" }]);
    asked = [];
    await there.run();
    expect(asked).toMatchObject([{ known: "a-1", code: "" }]);
  });

  it("only takes the panel's own words for an answer, before it lets go of how a step ended", async () => {
    there.install(program({ prepare: "exit 3" }), "k3y");
    answers = [
      job("a-1", "prepare"),
      302,
      "",
      "<!doctype html><title>rest</title>\n",
      "wait a moment, we are restarting\n",
      "rest\n",
    ];
    expect((await there.run()).exitCode).toBe(0);
    expect(told()).toEqual(Array(5).fill(["a-1", "3", ""]));
  });

  it("sends the end of what a step says, which is where it says why", async () => {
    there.install(program({ prepare: "perl -e 'print qq(\\0) . q(x) x 200000'\necho the end" }), "k3y");
    answers = [job("a-1", "prepare")];
    await there.run();
    expect(asked[1]?.said).toHaveLength(60_000 - 1);
    expect(asked[1]?.said.endsWith("xthe end")).toBe(true);
  });

  it.each([
    ["a command in the version", job("a-1", "deliver", { version: "1.1;touch\t../owned", previous: "1.0" })],
    [
      "a command in the version before",
      job("a-1", "back", { version: "1.0", previous: "$(touch ../owned)" }),
    ],
    ["a command in what was saved", job("a-1", "deliver", { version: "1.1", saved: "`touch ../owned`" })],
    ["a version that is the folder above", job("a-1", "deliver", { version: ".." })],
    ["a version before that is an option", job("a-1", "deliver", { previous: "-rf" })],
    ["a job that is a path", job("../../owned", "prepare")],
    ["a time that is not one", job("a-1", "prepare", { seconds: "1;touch ../owned" })],
    ["nothing it knows", "sh -c 'touch ../owned'\n"],
    ["a page of somebody else", "<!doctype html><title>do</title>\n"],
  ])("makes nothing of %s", async (_, answer) => {
    there.install(program(), "k3y");
    answers = [answer];
    await there.run();
    expect(asked).toHaveLength(1);
    expect(there.read("../owned")).toBeNull();
    expect(there.read("version")).toBe("1.0\n");
    expect(there.read("state/doing")).toBeNull();
  });

  it("tells how a step ended once the panel is there to hear it, and does it only once", async () => {
    there.install(program({ prepare: "echo x >>count\ncat count" }), "k3y");
    answers = [job("a-1", "prepare"), 503, 502, "rest\n"];
    expect((await there.run()).exitCode).toBe(0);
    expect(told()).toEqual(Array(3).fill(["a-1", "0", "x"]));

    // It went away for longer than the program waits. The next minute tells it.
    answers = [job("a-2", "prepare"), ...Array(120).fill(503)];
    expect((await there.run()).exitCode).toBe(1);
    asked = [];
    await there.run();
    expect(asked).toMatchObject([{ known: "a-2", code: "0", said: "x\nx" }]);
    expect(there.read("count")).toBe("x\nx\n");
    expect((await there.run()).exitCode).toBe(0);
    expect(asked.at(-1)).toMatchObject({ known: "a-2", code: "", said: "" });
  });

  it("says that it was stopped in the middle of a step", async () => {
    there.install(program({ prepare: "echo begun\nkill -9 $(cat pid)" }), "k3y");
    there.write(
      "program",
      (there.read("program") ?? "").replace("set -uf\n", () => "set -uf\necho $$ >there/pid\n"),
    );
    answers = [job("a-1", "prepare")];
    await there.run();
    await there.atRest();
    asked = [];
    await there.run();
    expect(asked).toMatchObject([
      { known: "a-1", code: "255", said: "begun\nThe program was stopped in the middle of it." },
    ]);
  });

  it("begins nothing else while the step of one that somebody ended is still at work", async () => {
    there.install(
      program({ prepare: "touch begun\nwhile [ ! -e enough ]; do sleep 1; done\ntouch over" }),
      "k3y",
    );
    answers = [job("a-1", "prepare")];
    const ended = there.run();
    while (there.read("begun") === null) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    there.cut();
    await ended;
    asked = [];
    expect(await there.run()).toEqual({ exitCode: 0, said: "" });
    expect(asked).toEqual([]);

    there.write("enough", "");
    await there.atRest();
    expect(there.read("over")).toBe("");
    await there.run();
    expect(asked).toMatchObject([{ known: "a-1", code: "255" }]);
  });

  it("runs once at a time, and lets go of what a step leaves behind it", async () => {
    // What a step starts and leaves running must not keep the next minute out.
    there.install(
      program({
        prepare:
          "perl -e 'sleep 5' >/dev/null 2>&1 &\ntouch begun\nperl -e 'select undef, undef, undef, 0.5'",
      }),
      "k3y",
    );
    answers = [job("a-1", "prepare")];
    const first = there.run();
    while (there.read("begun") === null) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await there.run()).toEqual({ exitCode: 0, said: "" });
    expect(asked).toHaveLength(1);
    await first;
    await there.run();
    expect(asked).toHaveLength(3);
  });

  describe("when it counts what the log of the site says", () => {
    const ONLY_LOGS = { current: null, prepare: null, deliver: null, back: null };
    const ASKED: Asked = {
      from: "2026-12-31T00:00:00.000Z",
      until: "2027-01-01T00:00:00.000Z",
      timeZone: "UTC",
      except: [],
      agent: null,
      paths: ["/", "/old*"],
    };
    const line = (time: string, address: string, code: number) =>
      `203.0.113.7 - jean [${time}] "GET ${address} HTTP/2.0" ${code} 512 "-" "Mozilla/5.0"\n`;
    const LOG =
      line("31/Dec/2026:10:00:00 +0000", "/", 200) +
      line("31/Dec/2026:10:00:01 +0000", "/old?mail=jean@mail.example", 404) +
      line("30/Dec/2026:10:00:01 +0000", "/", 500);
    const count = (id: string, changes: Partial<Asked> = {}, words: Record<string, string> = {}) => {
      const { seconds, values } = countJob(id, { ...ASKED, ...changes }, 20);
      const given = { seconds, ...values, ...words };
      return [
        `do ${id}`,
        "step logs",
        ...Object.entries(given).flatMap(([name, value]) => [value].flat().map((one) => `${name} ${one}`)),
        "",
      ].join("\n");
    };

    it("sends numbers, and keeps every line to itself", async () => {
      there.write("access.log", LOG);
      there.write("error.log", "open() failed, client: 203.0.113.9\n");
      const logs = 'echo "$FROM to $UNTIL" >given\ncat error.log >&2\ncat access.log';
      there.install(program({ ...ONLY_LOGS, logs }), "k3y");
      answers = [count("a-1"), count("a-2", { paths: [] })];
      expect(await there.run()).toEqual({ exitCode: 0, said: "" });
      const [first, second] = asked.slice(1);
      expect([first?.code, second?.code]).toEqual(["0", "0"]);
      expect(readCounted(first?.said ?? "", ASKED)).toMatchObject({
        isWhole: true,
        rest: [],
        numbers: {
          lines: 3,
          first: "2026-12-30T10:00:01.000Z",
          days: [{ seen: 2, answers: { 200: 1, 404: 1 } }],
          paths: [
            { path: "/", days: [{ 200: 1 }] },
            { path: "/old*", days: [{ 404: 1 }] },
          ],
          missing: [{ path: "/old", count: 1 }],
        },
      });
      expect(there.read("given")).toBe("2026-12-31T00:00:00Z to 2027-01-01T00:00:00Z\n");
      // Neither on its way to the panel, nor in what it writes down for itself.
      const kept = readdirSync(there.state).map((name) => there.read(`state/${name}`));
      expect([...asked.map(({ said }) => said), ...kept].join("\n")).not.toMatch(/203\.0|jean|Mozilla/);
    });

    it("says how the command ended, and nothing of what it said", async () => {
      there.write("access.log", LOG);
      const logs = "cat access.log\ncat access.log >&2\nexit 3";
      there.install(program({ ...ONLY_LOGS, logs }), "k3y");
      answers = [count("a-1")];
      await there.run();
      expect(asked[1]).toMatchObject({ known: "a-1", code: "3" });
      expect(asked[1]?.said).not.toContain("203");
    });

    it("waits for the command and for what it leaves behind, though no longer than it is told", async () => {
      there.write("access.log", LOG);
      there.install(program({ ...ONLY_LOGS, logs: "cat access.log\nsleep 60 &" }), "k3y");
      answers = [count("a-1", {}, { seconds: "1" })];
      await there.run();
      expect(asked[1]).toMatchObject({ known: "a-1", code: "124" });
      expect(readCounted(asked[1]?.said ?? "", ASKED).isWhole).toBe(false);
    });

    it("takes no word that is not what it should be", async () => {
      there.install(program({ ...ONLY_LOGS, logs: "touch done" }), "k3y");
      const all: Record<string, string>[] = [
        { from: "$(touch done)" },
        { marks: "1;2" },
        { except: "1 a" },
        { agent: "a`touch done`" },
        { path: "/a b" },
        { path: "/caf\u00e9" },
      ];
      for (const wrong of all) {
        answers = [count("a-1", {}, wrong)];
        expect((await there.run()).exitCode, JSON.stringify(wrong)).toBe(1);
      }
      expect([there.read("done"), there.read("state/known")]).toEqual([null, null]);
    });

    it("puts nothing online, whatever it is asked", async () => {
      there.install(program({ ...ONLY_LOGS, logs: "cat version" }, "*"), "k3y");
      answers = [job("a-1", "deliver"), job("a-2", "back"), job("a-3", "current")];
      await there.run();
      expect(told()).toEqual([
        ["a-1", "64", "Refused: 1.1 is not a version that may be put online here."],
        ["a-2", "64", "Refused: 1.1 never ran here."],
        ["a-3", "64", "There is no such step here, or no room to write it down."],
      ]);
    });

    it("does both when both are written in it, and doesn't count when that is not", async () => {
      there.write("access.log", LOG);
      const deliver = 'echo "$VERSION" >version';
      there.install(program({ deliver, logs: "cat access.log" }), "k3y");
      answers = [job("a-1", "current"), count("a-2"), job("a-3", "deliver")];
      await there.run();
      expect(told().map(([id, code]) => [id, code])).toEqual([
        ["a-1", "0"],
        ["a-2", "0"],
        ["a-3", "0"],
      ]);
      expect(there.read("version")).toBe("1.1\n");
      expect(there.read("state/ran")).toBe("1.0\n");

      there.install(program(), "k3y");
      asked = [];
      answers = [count("a-4")];
      await there.run();
      expect(told()).toEqual([["a-4", "64", "Refused:  is not a version that may be put online here."]]);
    });
  });

  it("says what its server lacks, and what the panel has against it", async () => {
    there.install(program(), "k3y");
    const [bare] = execFileSync("sh", ["-c", "command -v cat"]).toString().split("/cat");
    const lacking = await there.run(bare === "/bin" ? "/bin" : "/nowhere");
    expect([lacking.exitCode, asked.length]).toEqual([69, 0]);
    expect(lacking.said).toMatch(/^This needs \w+\.\n$/);

    answers = [401];
    const refused = await there.run();
    expect(refused.exitCode).toBe(1);
    expect(refused.said).toContain("401");
    // The key is in a file, and nowhere that others on that server could read it.
    expect(refused.said).not.toContain("k3y");

    // One that would not end what a step started, and would leave it at work while the version before is put back.
    there.tool("timeout", "#!/bin/sh\necho 'unrecognized option' >&2\nexit 1\n");
    const other = await there.run();
    expect([other, asked.length]).toEqual([
      { exitCode: 69, said: "This needs the timeout of coreutils.\n" },
      1,
    ]);
  });

  it("says that it lacks awk as well, once it counts", async () => {
    there.install(program({ logs: "cat access.log" }), "k3y");
    const here = ["curl", "flock", "sha256sum", "timeout"].map((name) => there.tool(name, "#!/bin/sh\n"));
    const ran = await there.run(dirname(here[0] ?? ""));
    expect([ran, asked.length]).toEqual([{ exitCode: 69, said: "This needs awk.\n" }, 0]);
  });
});

describe("what a program is written with", () => {
  it("can't leave its line, whatever a site is called", () => {
    const written = programText({
      name: "Shop\nrm -rf /\u2028x",
      host: "www.shop.example",
      panelUrl: "https://panel.example",
      steps: STEPS,
      versions: "*",
      at: new Date(0),
    });
    expect(written.split("\n")[1]).toBe(
      "# Shop rm -rf / x, www.shop.example: puts its new versions online, for Opsifier.",
    );
    expect(written).not.toMatch(/awk|logs/);
    expect(() =>
      programText({
        name: "Shop",
        host: "www.shop.example",
        panelUrl: "https://panel.example/'; true",
        steps: STEPS,
        versions: "*",
        at: new Date(0),
      }),
    ).toThrow("can't be written");
  });
});
