import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const PROGRAM = fileURLToPath(new URL("./runner/catcher.mjs", import.meta.url));

interface Catcher {
  folder: string;
  ports: number[];
  said(): string;
  program: ChildProcessWithoutNullStreams;
}

const running: Catcher[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  for (const { program, folder } of running.splice(0)) {
    program.kill("SIGKILL");
    await rm(folder, { recursive: true, force: true });
  }
});

async function start(env: Record<string, string> = {}): Promise<Catcher> {
  const folder = await mkdtemp(join(tmpdir(), "mailbox-"));
  const program = spawn(process.execPath, [PROGRAM], {
    env: { PATH: process.env.PATH, MAILBOX_FOLDER: folder, MAILBOX_PORTS: "0,0", ...env },
  });
  let said = "";
  program.stdout.on("data", (chunk) => {
    said += chunk;
  });
  program.stderr.on("data", (chunk) => {
    said += chunk;
  });
  await vi.waitFor(() => expect(said).toContain("Listening on"), 10_000);
  const ports = (/Listening on ([\d, ]+)/.exec(said)?.[1] ?? "").split(", ").map(Number);
  const catcher = { folder, ports, said: () => said, program };
  running.push(catcher);
  return catcher;
}

/** What is said to the catcher, and the codes it answers with. */
async function talk({ ports }: Catcher, ...turns: Array<string | Buffer>): Promise<string[]> {
  const socket = connect(ports[0] ?? 0, "127.0.0.1");
  sockets.push(socket);
  let heard = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    heard += chunk;
  });
  const codes = () => heard.split("\r\n").filter((line) => /^\d{3} /.test(line));
  await vi.waitFor(() => expect(codes()).toHaveLength(1));
  for (const [index, turn] of turns.entries()) {
    socket.write(turn);
    await vi.waitFor(() => expect(codes().length).toBeGreaterThan(index + 1), 10_000);
  }
  return codes().map((line) => line.slice(0, 3));
}

const filesOf = async ({ folder }: Catcher, end: string) =>
  (await readdir(folder)).filter((file) => file.endsWith(end)).sort();

const HELLO = ["EHLO site\r\n", "MAIL FROM:<site@example.com> SIZE=10\r\n", "RCPT TO:<a@example.com>\r\n"];

describe("the program that takes the mail", () => {
  it("keeps what was sent, to the letter, and who it was for", async () => {
    const catcher = await start();
    const content = "Subject: Hi\r\n\r\n.a dot\r\n..two\r\nd\xe9j\xe0\r\n";

    const codes = await talk(
      catcher,
      ...HELLO,
      "RCPT TO:<blind@example.com>\r\n",
      "DATA\r\n",
      Buffer.from(`${content.replace(/(^|\r\n)\./g, "$1..")}.\r\n`, "latin1"),
      "QUIT\r\n",
    );

    expect(codes).toEqual(["220", "250", "250", "250", "250", "354", "250", "221"]);
    const [file = ""] = await filesOf(catcher, ".eml");
    expect(file).toMatch(/^\d{13}-[0-9a-f]{8}\.eml$/);
    expect((await readFile(join(catcher.folder, file))).toString("latin1")).toBe(content);
    expect(JSON.parse(await readFile(join(catcher.folder, file.replace(".eml", ".json")), "utf8"))).toEqual({
      from: "site@example.com",
      to: ["a@example.com", "blind@example.com"],
      port: catcher.ports[0],
      hello: "site",
    });
    expect(catcher.said()).not.toContain("example.com");
  });

  it("takes 50 connections at once on a port, as the guide says, and another once one is closed", async () => {
    const catcher = await start();
    const heard: string[] = [];
    const open = (at: number) =>
      new Promise<void>((resolve) => {
        const socket = connect(catcher.ports[at] ?? 0, "127.0.0.1");
        sockets.push(socket);
        socket.once("data", (chunk) => heard.push(chunk.toString().slice(0, 3)) && resolve());
        socket.once("error", () => undefined);
        socket.once("close", () => heard.push("closed") && resolve());
      });
    for (let count = 0; count < 50; count += 1) {
      await open(0);
    }
    expect(heard).toEqual(Array.from({ length: 50 }, () => "220"));
    await open(0);
    expect(heard.at(-1)).toBe("closed");
    await open(1);
    expect(heard.at(-1)).toBe("220");

    sockets[0]?.end("QUIT\r\n");
    await vi.waitFor(async () => {
      await open(0);
      expect(heard.at(-1)).toBe("220");
    }, 10_000);
  });

  it("takes several messages at once and an end that comes in pieces", async () => {
    const catcher = await start();
    const one = "MAIL FROM:<>\r\nRCPT TO:<a@example.com>\r\nDATA\r\n";
    await talk(catcher, "HELO x\r\n");
    const socket = sockets[0] as Socket;
    socket.write(`${one}first\r\n.\r\n${one}.\r\n${one}third\r\n`);
    for (const piece of ["\r", "\n.", "\r\n"]) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      socket.write(piece);
    }

    await vi.waitFor(async () => expect(await filesOf(catcher, ".eml")).toHaveLength(3));
    const kept = (await filesOf(catcher, ".eml")).map((file) => readFile(join(catcher.folder, file), "utf8"));
    expect(await Promise.all(kept)).toEqual(["first\r\n", "", "third\r\n\r\n"]);
  });

  it("lets anybody in, and keeps what they sign in with nowhere", async () => {
    const catcher = await start();
    const secret = Buffer.from("\0user\0pass-word-1").toString("base64");

    const codes = await talk(
      catcher,
      `AUTH PLAIN ${secret}\r\n`,
      "AUTH PLAIN\r\n",
      `${secret}\r\n`,
      "AUTH LOGIN\r\n",
      "dXNlcg==\r\n",
      "cGFzcy13b3JkLTE=\r\n",
      "AUTH LOGIN dXNlcg==\r\n",
      "cGFzcy13b3JkLTE=\r\n",
      "AUTH CRAM-MD5\r\n",
      ...HELLO,
      "DATA\r\n",
      "x\r\n.\r\n",
    );

    expect(codes.slice(1, 10)).toEqual(["235", "334", "235", "334", "334", "235", "334", "235", "504"]);
    const all = await Promise.all(
      (await readdir(catcher.folder)).map((file) => readFile(join(catcher.folder, file), "utf8")),
    );
    for (const hidden of [secret, "cGFzcy13b3JkLTE=", "pass-word-1", "dXNlcg=="]) {
      expect(`${all.join()}${catcher.said()}`).not.toContain(hidden);
    }
  });

  it("says what is out of order, and offers no encryption", async () => {
    const catcher = await start();

    expect(
      await talk(
        catcher,
        "RCPT TO:<a@example.com>\r\n",
        "DATA\r\n",
        "MAIL anything\r\n",
        "STARTTLS\r\n",
        "HELP\r\n",
        "MAIL FROM:<a@example.com>\r\n",
        "RCPT TO:<>\r\n",
      ),
    ).toEqual(["220", "503", "503", "501", "502", "500", "250", "501"]);
  });

  it("refuses a message that is too large, announced or not, and takes the next one", async () => {
    const catcher = await start({ MAILBOX_MAX_MESSAGE_BYTES: "1000" });
    const [hello = "", , recipient = ""] = HELLO;

    const codes = await talk(
      catcher,
      hello,
      "MAIL FROM:<a@example.com> SIZE=2000\r\n",
      "MAIL FROM:<a@example.com>\r\n",
      recipient,
      "DATA\r\n",
      `${"x".repeat(5000)}\r\n.\r\n`,
      "MAIL FROM:<a@example.com>\r\n",
      recipient,
      "DATA\r\n",
      "small\r\n.\r\n",
    );

    expect(codes).toEqual(["220", "250", "552", "250", "250", "354", "552", "250", "250", "354", "250"]);
    expect(await filesOf(catcher, ".eml")).toHaveLength(1);
  });

  it("takes the oldest away past what it may keep", async () => {
    const catcher = await start({ MAILBOX_MAX_MESSAGES: "3" });
    for (let index = 0; index < 5; index += 1) {
      await talk(catcher, ...HELLO, "DATA\r\n", `message ${index}\r\n.\r\n`);
    }

    const left = await filesOf(catcher, ".eml");
    expect(await filesOf(catcher, ".json")).toEqual(left.map((file) => file.replace(".eml", ".json")));
    const contents = await Promise.all(left.map((file) => readFile(join(catcher.folder, file), "utf8")));
    expect(contents).toEqual(["message 2\r\n", "message 3\r\n", "message 4\r\n"]);
  });

  it("closes on a line without an end and on whoever says nothing", async () => {
    const catcher = await start({ MAILBOX_IDLE_MS: "300" });
    for (const said of ["x".repeat(10_000), ""]) {
      const socket = connect(catcher.ports[1] ?? 0, "127.0.0.1");
      sockets.push(socket);
      socket.resume();
      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.write(said);
      await closed;
    }
  });
});
