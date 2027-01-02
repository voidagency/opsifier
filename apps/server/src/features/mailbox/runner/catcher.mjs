/**
 * Takes the mail of a project and sends none of it. It speaks enough of SMTP (RFC 5321) for what sites write
 * with, says yes to everybody, and keeps each message as two files of its folder: what was sent, and who it was
 * for. The panel reads them there.
 *
 * It offers no encryption: what a site says to it stays on the network of its project, and a name that it
 * answers for is not one it could have a certificate for. Whoever signs in is let in, and what they sign in
 * with is read past and kept nowhere.
 */
import { randomBytes } from "node:crypto";
import { chownSync, mkdirSync } from "node:fs";
import { readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

const numbers = (text) => (text ?? "").split(",").filter(Boolean).map(Number);

const FOLDER = process.env.MAILBOX_FOLDER ?? "/mail";
const PORTS = numbers(process.env.MAILBOX_PORTS ?? "25,587,2525,1025");
const MAX_MESSAGES = Number(process.env.MAILBOX_MAX_MESSAGES ?? 500);
const MAX_BYTES = Number(process.env.MAILBOX_MAX_BYTES ?? 200 * 1024 * 1024);
const MAX_MESSAGE_BYTES = Number(process.env.MAILBOX_MAX_MESSAGE_BYTES ?? 25 * 1024 * 1024);
const MAX_LINE_BYTES = 4096;
const MAX_RECIPIENTS = 1000;
const MAX_CONNECTIONS = 50;
const IDLE_MS = Number(process.env.MAILBOX_IDLE_MS ?? 60_000);
/** Nobody's account, which owns nothing else. */
const NOBODY = 65_534;
const CRLF = Buffer.from("\r\n");
const END = Buffer.from("\r\n.\r\n");

const say = (text) => console.log(`${new Date().toISOString()} ${text}`);
const idOf = (file) => file.slice(0, file.lastIndexOf("."));

/** Takes the oldest messages away until the rest is within the limits. */
async function makeRoom() {
  const files = (await readdir(FOLDER))
    .filter((file) => /^\d{13}-[0-9a-f]{8}\.(eml|json)$/.test(file))
    .sort();
  const sizes = new Map();
  for (const file of files) {
    const { size } = await stat(join(FOLDER, file)).catch(() => ({ size: 0 }));
    sizes.set(idOf(file), (sizes.get(idOf(file)) ?? 0) + size);
  }
  let bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  let left = sizes.size;
  for (const [id, size] of sizes) {
    if (left <= MAX_MESSAGES && bytes <= MAX_BYTES) {
      break;
    }
    // What makes it a message goes first, so that none is ever seen without who it was for.
    await unlink(join(FOLDER, `${id}.eml`)).catch(() => {});
    await unlink(join(FOLDER, `${id}.json`)).catch(() => {});
    bytes -= size;
    left -= 1;
  }
}

/** One at a time, so that two messages don't both count the folder before either is there. */
let last = Promise.resolve();
let clock = 0;

function keep(envelope, content) {
  const kept = last.then(async () => {
    // Two in the same millisecond still have an order.
    clock = Math.max(Date.now(), clock + 1);
    const id = `${clock}-${randomBytes(4).toString("hex")}`;
    await writeFile(join(FOLDER, `${id}.json`), JSON.stringify(envelope));
    await writeFile(join(FOLDER, `${id}.part`), content);
    await rename(join(FOLDER, `${id}.part`), join(FOLDER, `${id}.eml`));
    await makeRoom();
    return id;
  });
  last = kept.catch(() => {});
  return kept;
}

/** The address of `MAIL FROM:<a@b> SIZE=1`, or null for what is not one. An empty one is allowed. */
function addressIn(text) {
  const match = /^\s*<([^<>\r\n]*)>/.exec(text) ?? /^\s*([^\s<>]+)/.exec(text);
  return match === null ? null : match[1].replace(/^@[^:]*:/, "").slice(0, 320);
}

function serve(socket, port) {
  let waiting = Buffer.alloc(0);
  let mode = "command";
  let from = null;
  let recipients = [];
  let name = "";
  /** The message as it comes, a piece at a time, and the end of the last pieces, where its end may be cut in two. */
  let pieces = [];
  let size = 0;
  let isTooLong = false;
  let work = Promise.resolve();

  const reply = (code, text) => socket.write(`${code} ${text}\r\n`);
  const forget = () => {
    from = null;
    recipients = [];
  };

  function hello(word, text) {
    name = text.slice(0, 255);
    forget();
    if (word === "HELO") {
      reply(250, "opsifier-mailbox");
      return;
    }
    const offers = [`SIZE ${MAX_MESSAGE_BYTES}`, "8BITMIME", "SMTPUTF8", "PIPELINING", "AUTH PLAIN LOGIN"];
    const lines = ["opsifier-mailbox", ...offers];
    socket.write(
      lines.map((line, index) => `250${index === lines.length - 1 ? " " : "-"}${line}\r\n`).join(""),
    );
  }

  function signIn(text) {
    const [kind = "", given] = text.trim().split(/\s+/);
    if (kind.toUpperCase() === "LOGIN") {
      // The name, unless it came along, then the password.
      mode = given === undefined ? "login-name" : "login-password";
      reply(334, given === undefined ? "VXNlcm5hbWU6" : "UGFzc3dvcmQ6");
    } else if (kind.toUpperCase() !== "PLAIN") {
      reply(504, "Only PLAIN and LOGIN are known here");
    } else if (given === undefined) {
      mode = "plain";
      reply(334, "");
    } else {
      reply(235, "Signed in");
    }
  }

  function command(line) {
    const [, word = "", rest = ""] = /^(\S*)\s*(.*)$/.exec(line) ?? [];
    switch (word.toUpperCase()) {
      case "EHLO":
      case "HELO":
        return hello(word.toUpperCase(), rest);
      case "AUTH":
        return signIn(rest);
      case "MAIL": {
        const address = /^FROM:/i.test(rest) ? addressIn(rest.slice(5)) : null;
        const announced = Number(/\sSIZE=(\d+)/i.exec(rest)?.[1] ?? 0);
        if (address === null) {
          return reply(501, "Write MAIL FROM:<address>");
        }
        if (announced > MAX_MESSAGE_BYTES) {
          return reply(552, "This message is too large");
        }
        forget();
        from = address;
        return reply(250, "OK");
      }
      case "RCPT": {
        const address = /^TO:/i.test(rest) ? addressIn(rest.slice(3)) : null;
        if (from === null) {
          return reply(503, "MAIL comes first");
        }
        if (address === null || address === "") {
          return reply(501, "Write RCPT TO:<address>");
        }
        if (recipients.length >= MAX_RECIPIENTS) {
          return reply(452, "Too many recipients");
        }
        recipients.push(address);
        return reply(250, "OK");
      }
      case "DATA":
        if (recipients.length === 0) {
          return reply(503, "RCPT comes first");
        }
        mode = "data";
        pieces = [];
        size = 0;
        isTooLong = false;
        // A message that is empty ends with its first line, and the end is looked for with what comes before it.
        waiting = Buffer.concat([CRLF, waiting]);
        return reply(354, "End with a line that holds a dot alone");
      case "RSET":
        forget();
        return reply(250, "OK");
      case "NOOP":
        return reply(250, "OK");
      case "VRFY":
        return reply(252, "Everybody is welcome");
      case "QUIT":
        reply(221, "Bye");
        return socket.end();
      case "STARTTLS":
        return reply(502, "There is no encryption here: the message stays on this project's network");
      default:
        return reply(500, "Unknown command");
    }
  }

  function line(text) {
    if (mode === "login-name") {
      mode = "login-password";
      return reply(334, "UGFzc3dvcmQ6");
    }
    if (mode === "login-password" || mode === "plain") {
      mode = "command";
      return text === "*" ? reply(501, "Given up") : reply(235, "Signed in");
    }
    return command(text);
  }

  const take = (piece) => {
    size += piece.length;
    isTooLong ||= size > MAX_MESSAGE_BYTES + 2;
    if (isTooLong) {
      pieces = [];
    } else {
      pieces.push(piece);
    }
  };

  async function finish() {
    mode = "command";
    const envelope = { from, to: recipients, port, hello: name };
    // The line break put in front of it is not its own. A line that starts with a dot was given one more to get here.
    const content = Buffer.from(
      Buffer.concat(pieces)
        .subarray(2)
        .toString("latin1")
        .replace(/(^|\r\n)\./g, "$1"),
      "latin1",
    );
    const wasTooLong = isTooLong;
    pieces = [];
    forget();
    if (wasTooLong) {
      say(`Refused a message larger than ${MAX_MESSAGE_BYTES} bytes.`);
      return reply(552, "This message is too large");
    }
    try {
      const id = await keep(envelope, content);
      say(
        `Kept a message for ${envelope.to.length} recipient${envelope.to.length === 1 ? "" : "s"}, sent to none.`,
      );
      return reply(250, `OK ${id}`);
    } catch (error) {
      say(`Could not keep a message: ${error.code ?? "unknown"}.`);
      return reply(451, "This message could not be kept");
    }
  }

  async function read() {
    while (waiting.length > 0 && !socket.destroyed) {
      if (mode === "data") {
        const end = waiting.indexOf(END);
        if (end === -1) {
          const sure = waiting.length - (END.length - 1);
          if (sure > 0) {
            take(waiting.subarray(0, sure));
            waiting = Buffer.from(waiting.subarray(sure));
          }
          return;
        }
        take(waiting.subarray(0, end + 2));
        waiting = Buffer.from(waiting.subarray(end + END.length));
        await finish();
        continue;
      }
      const end = waiting.indexOf("\n");
      if (end === -1 || end > MAX_LINE_BYTES) {
        if (waiting.length > MAX_LINE_BYTES) {
          reply(500, "This line is too long");
          socket.destroySoon();
        }
        return;
      }
      const text = waiting.subarray(0, end).toString("utf8").replace(/\r$/, "");
      waiting = waiting.subarray(end + 1);
      line(text);
    }
  }

  socket.setTimeout(IDLE_MS, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk) => {
    socket.pause();
    work = work
      .then(() => {
        waiting = Buffer.concat([waiting, chunk]);
        return read();
      })
      .catch(() => socket.destroy())
      .finally(() => socket.resume());
  });
  reply(220, "opsifier-mailbox ESMTP");
}

mkdirSync(FOLDER, { recursive: true });
const servers = await Promise.all(
  PORTS.map(
    (port) =>
      new Promise((resolve, reject) => {
        const server = createServer((socket) => serve(socket, server.address()?.port ?? port));
        server.maxConnections = MAX_CONNECTIONS;
        server.once("error", reject);
        server.listen(port, () => resolve(server));
      }),
  ),
);
// The ports are open: nothing that follows takes more than writing in one folder.
if (process.getuid?.() === 0) {
  chownSync(FOLDER, NOBODY, NOBODY);
  process.setgroups([]);
  process.setgid(NOBODY);
  process.setuid(NOBODY);
}
say(`Listening on ${servers.map((server) => server.address().port).join(", ")}. Nothing leaves from here.`);
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => last.finally(() => process.exit(0)));
}
