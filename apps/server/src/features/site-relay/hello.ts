/** As much of a connection's beginning as is read to find the name it asks for. Browsers send about 2 KB. */
export const MAX_HELLO_BYTES = 64 * 1024;

const RECORD_HEADER = 5;
const HANDSHAKE_RECORD = 22;
const MESSAGE_HEADER = 4;
const CLIENT_HELLO = 1;
const SERVER_NAME = 0;

/** Reads numbers and parts one after the other. Throws a `RangeError` past the end. */
class Cursor {
  private at = 0;

  constructor(private readonly bytes: Buffer) {}

  number(size: number): number {
    return this.part(size).readUIntBE(0, size);
  }

  part(size: number): Buffer {
    const end = this.at + size;
    if (end > this.bytes.length) {
      throw new RangeError("There is less than it says.");
    }
    const part = this.bytes.subarray(this.at, end);
    this.at = end;
    return part;
  }

  /** A part that starts with its own length, in so many bytes. */
  measured(sizeOfLength: number): Buffer {
    return this.part(this.number(sizeOfLength));
  }

  get done(): boolean {
    return this.at >= this.bytes.length;
  }
}

/** The first message of a TLS connection, put together again when it came in several records. */
function firstMessage(start: Buffer): Buffer | null | undefined {
  let message = Buffer.alloc(0);
  let at = 0;
  for (;;) {
    if (start.length > at && start[at] !== HANDSHAKE_RECORD) {
      return null;
    }
    if (start.length < at + RECORD_HEADER) {
      return undefined;
    }
    const end = at + RECORD_HEADER + start.readUInt16BE(at + 3);
    if (start.length < end) {
      return undefined;
    }
    message = Buffer.concat([message, start.subarray(at + RECORD_HEADER, end)]);
    at = end;
    if (message.length >= MESSAGE_HEADER) {
      const whole = MESSAGE_HEADER + message.readUIntBE(1, 3);
      if (message[0] !== CLIENT_HELLO) {
        return null;
      }
      if (message.length >= whole) {
        return message.subarray(MESSAGE_HEADER, whole);
      }
    }
  }
}

function nameIn(hello: Buffer): string | null {
  const cursor = new Cursor(hello);
  // Its version, its random bytes, then the session, the ciphers and the compressions it offers.
  cursor.part(2 + 32);
  cursor.measured(1);
  cursor.measured(2);
  cursor.measured(1);
  if (cursor.done) {
    return null;
  }
  const extensions = new Cursor(cursor.measured(2));
  while (!extensions.done) {
    const type = extensions.number(2);
    const content = extensions.measured(2);
    if (type === SERVER_NAME) {
      const names = new Cursor(new Cursor(content).measured(2));
      // One of its kinds exists: the name of a host, which is 0.
      return names.number(1) === 0 ? names.measured(2).toString("latin1").toLowerCase() : null;
    }
  }
  return null;
}

/**
 * The server a TLS connection asks for in its first message, which is not encrypted. Undefined while more
 * of that message has to come, and null when it names nobody or is something else.
 */
export function askedServer(start: Buffer): string | null | undefined {
  try {
    const hello = firstMessage(start);
    return hello == null ? hello : nameIn(hello);
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}
