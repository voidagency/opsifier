/** What a server answered to one request. */
export interface HttpAnswer {
  status: number;
  /** By name in lowercase. */
  headers: ReadonlyMap<string, string>;
  body: Buffer;
}

/** What came back is not an answer anyone can read, or is longer than anything asked for could be. */
export class HttpAnswerError extends Error {}

const MAX_HEAD_BYTES = 32 * 1024;
const MAX_CHUNK_LINE_BYTES = 1024;
const HEAD_END = "\r\n\r\n";
const LINE_END = "\r\n";
const STATUS_LINE = /^HTTP\/1\.[01] ([2-5]\d{2})(?: .*)?$/;
const HEADER_LINE = /^([\w!#$%&'*+.^`|~-]+):[ \t]*(.*?)[ \t]*$/;

interface Head {
  status: number;
  headers: Map<string, string>;
}

function parseHead(text: string): Head {
  const [first = "", ...lines] = text.split(LINE_END);
  const status = STATUS_LINE.exec(first)?.[1];
  if (status === undefined) {
    throw new HttpAnswerError("What answered does not speak HTTP.");
  }
  const headers = new Map<string, string>();
  for (const line of lines) {
    const [, name, value = ""] = HEADER_LINE.exec(line) ?? [];
    if (name === undefined) {
      throw new HttpAnswerError("The answer has a header that can't be read.");
    }
    headers.set(name.toLowerCase(), value);
  }
  return { status: Number(status), headers };
}

/** How the end of a body is told: by its length, by a last empty piece, or by the connection's own end. */
type Framing = { by: "length"; left: number } | { by: "chunks" } | { by: "close" };

function framingOf({ status, headers }: Head): Framing {
  if (status === 204 || status === 304) {
    return { by: "length", left: 0 };
  }
  if (/(?:^|,)\s*chunked$/i.test(headers.get("transfer-encoding") ?? "")) {
    return { by: "chunks" };
  }
  const length = headers.get("content-length");
  if (length === undefined) {
    return { by: "close" };
  }
  if (!/^\d{1,15}$/.test(length)) {
    throw new HttpAnswerError("The answer gives a length that can't be read.");
  }
  return { by: "length", left: Number(length) };
}

/**
 * Reads the answers of one connection, a request at a time, as their bytes come in. It is all there is to
 * HTTP on this side: the connection itself is a process in a container, which only passes bytes on.
 */
export class HttpAnswers {
  private pieces: Buffer[] = [];
  private held = 0;
  /** Nothing new can be said before this many bytes are there. Spares joining the pieces each time one comes. */
  private needed = 1;
  private head: Head | null = null;
  private framing: Framing | null = null;
  private body: Buffer[] = [];
  private bodyBytes = 0;

  /** What was asked with HEAD is answered with no body, whatever length its header gives. */
  private bodiless: () => boolean = () => false;

  constructor(private readonly maxBodyBytes: number) {}

  /** Says, each time an answer starts, whether it is one to a HEAD. */
  expecting(isHead: () => boolean): this {
    this.bodiless = isHead;
    return this;
  }

  /** The answer these bytes complete, or null while there is more to come. */
  push(piece: Buffer): HttpAnswer | null {
    this.pieces.push(piece);
    this.held += piece.length;
    return this.held < this.needed ? null : this.read();
  }

  /** The connection has ended, which some answers have for only end. */
  end(): HttpAnswer | null {
    return this.head !== null && this.framing?.by === "close" ? this.take(this.head) : null;
  }

  private read(): HttpAnswer | null {
    let data = Buffer.concat(this.pieces);
    const wait = (forBytes: number): null => {
      this.pieces = [data];
      this.held = data.length;
      this.needed = forBytes;
      return null;
    };

    if (this.head === null) {
      const end = data.indexOf(HEAD_END);
      if (end > MAX_HEAD_BYTES || (end === -1 && data.length > MAX_HEAD_BYTES)) {
        throw new HttpAnswerError("The answer starts with more than anyone would send.");
      }
      if (end === -1) {
        return wait(data.length + 1);
      }
      this.head = parseHead(data.toString("latin1", 0, end));
      this.framing = this.bodiless() ? { by: "length", left: 0 } : framingOf(this.head);
      data = data.subarray(end + HEAD_END.length);
    }

    const { framing } = this;
    if (framing?.by === "close") {
      this.keep(data);
      data = Buffer.alloc(0);
      return wait(1);
    }
    if (framing?.by === "length") {
      this.assertFits(framing.left);
      if (data.length < framing.left) {
        return wait(framing.left);
      }
      this.keep(data.subarray(0, framing.left));
      return this.takeAndLeave(this.head, data.subarray(framing.left));
    }

    for (;;) {
      const lineEnd = data.indexOf(LINE_END);
      if (lineEnd === -1) {
        if (data.length > MAX_CHUNK_LINE_BYTES) {
          throw new HttpAnswerError("The answer is cut in pieces that can't be read.");
        }
        return wait(data.length + 1);
      }
      const size = /^([0-9a-f]{1,8})[ \t]*(?:;.*)?$/i.exec(data.toString("latin1", 0, lineEnd))?.[1];
      if (size === undefined) {
        throw new HttpAnswerError("The answer is cut in pieces that can't be read.");
      }
      const start = lineEnd + LINE_END.length;
      const end = start + Number.parseInt(size, 16);
      this.assertFits(end - start);
      if (data.length < end + LINE_END.length) {
        return wait(end + LINE_END.length);
      }
      if (data.toString("latin1", end, end + LINE_END.length) !== LINE_END) {
        throw new HttpAnswerError("The answer is cut in pieces that can't be read.");
      }
      this.keep(data.subarray(start, end));
      data = data.subarray(end + LINE_END.length);
      if (end === start) {
        return this.takeAndLeave(this.head, data);
      }
    }
  }

  private assertFits(more: number): void {
    if (this.bodyBytes + more > this.maxBodyBytes) {
      throw new HttpAnswerError("The answer is longer than the panel takes.");
    }
  }

  private keep(data: Buffer): void {
    this.assertFits(data.length);
    this.body.push(data);
    this.bodyBytes += data.length;
  }

  private takeAndLeave(head: Head, rest: Buffer): HttpAnswer {
    this.pieces = [rest];
    this.held = rest.length;
    return this.take(head);
  }

  private take({ status, headers }: Head): HttpAnswer {
    const answer = { status, headers, body: Buffer.concat(this.body) };
    this.head = null;
    this.framing = null;
    this.body = [];
    this.bodyBytes = 0;
    this.needed = this.held + 1;
    return answer;
  }
}
