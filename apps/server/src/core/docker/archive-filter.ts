import { Transform, type TransformCallback } from "node:stream";

const BLOCK = 512;
const NOTHING = Buffer.alloc(0);
/** What can be said about one entry before it, its name most of all. Linux takes no longer one than 4 KB. */
const MAX_NOTES_BYTES = 1024 * 1024;

/** Entries that are what their header says, with no content after it whatever size it gives. */
const HEADER_ONLY = new Set(["1", "2", "3", "4", "5", "6"]);
const FOLDER = "5";
/** What says more about the next entry: its whole name, or that of what it links to. */
const NOTES = new Set(["x", "L", "K"]);
const FOR_ALL = "g";

/** One entry of the archive Docker makes of a folder. */
export interface ArchivedEntry {
  /** From the folder that was asked for, whose own name comes first. No slash at the end. */
  name: string;
  isFolder: boolean;
  /** In milliseconds. */
  modifiedAt: number;
}

/** More than there is room for. What had gone through before is on its way already. */
export class ArchiveTooLargeError extends Error {
  override readonly name = "ArchiveTooLargeError";
}

/** Docker says nothing of a file that got shorter while it was read: its archive only stops there. */
export class ArchiveCutShortError extends Error {
  override readonly name = "ArchiveCutShortError";
}

const padded = (bytes: number): number => Math.ceil(bytes / BLOCK) * BLOCK;

function textAt(block: Buffer, from: number, length: number): string {
  const field = block.subarray(from, from + length);
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end === -1 ? field.length : end);
}

function numberAt(block: Buffer, from: number, length: number): number {
  const field = block.subarray(from, from + length);
  const first = field[0] ?? 0;
  if ((first & 0x80) === 0) {
    return Number.parseInt(textAt(block, from, length).trim() || "0", 8);
  }
  // Too large for eight digits: in bytes, the first bit aside.
  return field.subarray(1).reduce((total, byte) => total * 256 + byte, first & 0x7f);
}

/** `length key=value` and a line end, where the length counts all of it. */
function recordsIn(notes: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  for (let at = 0; at < notes.length; ) {
    const space = notes.indexOf(" ", at);
    const length = Number(notes.toString("latin1", at, Math.max(at, space)));
    if (space === -1 || !Number.isInteger(length) || length <= space - at || at + length > notes.length) {
      throw new Error("The archive has notes that can't be read.");
    }
    const record = notes.toString("utf8", space + 1, at + length - 1);
    const equals = record.indexOf("=");
    records.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return records;
}

/**
 * Lets through the entries of an archive that are wanted, byte for byte, and leaves out the others. Docker makes the
 * archive and another Docker call reads what is left of it, so nothing here says what an entry may be.
 */
export class ArchiveFilter extends Transform {
  /** What went through, folders aside. */
  files = 0;
  bytes = 0;

  /** The start of a header that isn't all there. */
  private header: Buffer = NOTHING;
  /** What is still to come of the content that follows the last header. */
  private left = 0;
  private isPassing = false;
  /** What came before an entry, kept until the entry says whether any of it is wanted. */
  private ahead: Buffer[] = [];
  private note: { type: string; bytes: number; parts: Buffer[] } | null = null;
  private said: { name?: string; bytes?: number; modifiedAt?: number } = {};
  private hasEnded = false;

  constructor(
    private readonly wants: (entry: ArchivedEntry) => boolean,
    private readonly maxBytes: number,
  ) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    try {
      this.pass(chunk);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    callback(
      this.hasEnded ? null : new ArchiveCutShortError("Docker stopped before the end of the archive."),
    );
  }

  private pass(chunk: Buffer): void {
    for (let at = 0; at < chunk.length; ) {
      if (this.hasEnded) {
        this.push(chunk.subarray(at));
        return;
      }
      if (this.left > 0) {
        const piece = chunk.subarray(at, at + this.left);
        at += piece.length;
        this.left -= piece.length;
        this.takeContent(piece);
        continue;
      }
      const piece = chunk.subarray(at, at + BLOCK - this.header.length);
      at += piece.length;
      this.header = Buffer.concat([this.header, piece]);
      if (this.header.length === BLOCK) {
        const header = this.header;
        this.header = NOTHING;
        this.takeHeader(header);
      }
    }
  }

  private takeContent(piece: Buffer): void {
    if (this.note === null) {
      if (this.isPassing) {
        this.push(piece);
      }
      return;
    }
    // Kept past this call, when the piece it belongs to is given back.
    const copy = Buffer.from(piece);
    this.ahead.push(copy);
    this.note.parts.push(copy);
    if (this.left === 0) {
      this.readNote();
    }
  }

  private takeHeader(header: Buffer): void {
    if (header.every((byte) => byte === 0)) {
      this.hasEnded = true;
      this.push(header);
      return;
    }
    const type = String.fromCharCode(header[156] ?? 0);
    const size = numberAt(header, 124, 12);
    if (NOTES.has(type)) {
      if (!(size <= MAX_NOTES_BYTES)) {
        throw new Error("The archive has notes that can't be read.");
      }
      this.ahead.push(header);
      this.note = { type, bytes: size, parts: [] };
      this.left = padded(size);
      if (this.left === 0) {
        this.readNote();
      }
      return;
    }
    if (type === FOR_ALL) {
      this.isPassing = true;
      this.left = padded(size);
      this.push(header);
      return;
    }
    this.takeEntry(header, type, size);
  }

  private takeEntry(header: Buffer, type: string, size: number): void {
    const isPosix = header.toString("latin1", 257, 263) === "ustar\0";
    const folder = isPosix ? textAt(header, 345, 155) : "";
    const short = textAt(header, 0, 100);
    const { name = folder === "" ? short : `${folder}/${short}`, bytes = size } = this.said;
    const { modifiedAt = numberAt(header, 136, 12) * 1000 } = this.said;
    const content = HEADER_ONLY.has(type) ? 0 : bytes;
    if (!Number.isSafeInteger(content) || content < 0) {
      throw new Error("The archive has a size that can't be read.");
    }
    const ahead = this.ahead;
    this.ahead = [];
    this.said = {};
    this.left = padded(content);
    this.isPassing = this.wants({ name: name.replace(/\/+$/, ""), isFolder: type === FOLDER, modifiedAt });
    if (!this.isPassing) {
      return;
    }
    this.files += type === FOLDER ? 0 : 1;
    this.bytes += content;
    if (this.bytes > this.maxBytes) {
      throw new ArchiveTooLargeError("There is not enough room for it.");
    }
    for (const block of ahead) {
      this.push(block);
    }
    this.push(header);
  }

  private readNote(): void {
    const { type, bytes, parts } = this.note as NonNullable<typeof this.note>;
    this.note = null;
    const notes = Buffer.concat(parts).subarray(0, bytes);
    if (type === "L") {
      this.said.name = textAt(notes, 0, notes.length);
      return;
    }
    if (type === "x") {
      const records = recordsIn(notes);
      const name = records.get("path");
      const size = records.get("size");
      const modified = records.get("mtime");
      this.said = {
        ...this.said,
        ...(name === undefined ? {} : { name }),
        ...(size === undefined ? {} : { bytes: Number(size) }),
        ...(modified === undefined ? {} : { modifiedAt: Number(modified) * 1000 }),
      };
    }
  }
}
