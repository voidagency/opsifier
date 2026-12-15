import { Transform, type TransformCallback } from "node:stream";
import { humanSize } from "../backups/run";
import {
  isUnsafeEntryName,
  MAX_UNPACKED_DEPTH,
  MAX_UNPACKED_ENTRIES,
  UnsafeArchiveError,
} from "../service-tabs/source/build/archive";

const BLOCK = 512;
/** What a tar header has room for. A longer name goes in an entry of its own, before the one it names. */
const NAME_BYTES = 100;
const MAX_LONG_NAME_BYTES = 64 * 1024;
const LONG_NAME_ENTRY = "././@LongLink";
/** Where a Mac puts what only a Mac reads, in every zip it makes. */
const MAC_FOLDER = "__MACOSX";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Bytes 128 to 255 of the code page in which Windows still writes a name that fits it, in a zip. */
const CODE_PAGE_850 =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤" +
  "ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0";

const fromCodePage850 = (bytes: Buffer): string =>
  Array.from(bytes, (byte) =>
    byte < 128 ? String.fromCharCode(byte) : CODE_PAGE_850.charAt(byte - 128),
  ).join("");

export interface ArchiveRules {
  /** Leaves out the one folder that everything in the archive is in. */
  stripTopFolder: boolean;
  /** What the files may add up to. */
  maxBytes: number;
  /** Names may be in the code page of old zips, when they are not UTF-8. */
  fromZip: boolean;
}

/** What an archive puts in a volume. */
export interface ArchiveContent {
  files: number;
  folders: number;
  /** Symbolic links, which a backup of the volume refuses. */
  links: number;
  bytes: number;
  /** The folder everything is in, when there is one. */
  topFolder: string | null;
  /** The first name that had to be read as an old zip's. */
  convertedName: string | null;
  /** The files and folders whose mode keeps everyone but their owner and its group out. */
  closed: number;
}

type Kind = "file" | "folder" | "link" | "hard link";

const KINDS: Record<string, Kind | undefined> = {
  "0": "file",
  "\0": "file",
  "1": "hard link",
  "2": "link",
  "5": "folder",
};

/** What a mode has to give everyone for them to read it. */
const OPEN: Partial<Record<Kind, number>> = { file: 0o004, folder: 0o005 };

const shown = (name: string): string => JSON.stringify(name.length > 200 ? `${name.slice(0, 200)}…` : name);

const upToNul = (field: Buffer): Buffer => {
  const end = field.indexOf(0);
  return end === -1 ? field : field.subarray(0, end);
};

/** A number in a header: digits in base eight, or GNU's plain binary for one too large for them. */
function numberIn(field: Buffer): number {
  if (((field[0] ?? 0) & 0x80) !== 0) {
    return field.subarray(1).reduce((value, byte) => value * 256 + byte, (field[0] ?? 0) & 0x7f);
  }
  return Number.parseInt(upToNul(field).toString("latin1").trim() || "0", 8);
}

const modeIn = (header: Buffer): number => numberIn(header.subarray(100, 108)) & 0o777;

const octal = (value: number, length: number): string => `${value.toString(8).padStart(length - 1, "0")}\0`;

function setField(header: Buffer, offset: number, length: number, value: Buffer): void {
  header.fill(0, offset, offset + length);
  value.copy(header, offset, 0, length);
}

function seal(header: Buffer): Buffer {
  header.fill(0x20, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return header;
}

function longName(flag: "L" | "K", name: Buffer): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(LONG_NAME_ENTRY, 0, "latin1");
  header.write(octal(0o644, 8), 100, "latin1");
  header.write(octal(0, 8), 108, "latin1");
  header.write(octal(0, 8), 116, "latin1");
  header.write(octal(name.length + 1, 12), 124, "latin1");
  header.write(octal(0, 12), 136, "latin1");
  header.write(flag, 156, "latin1");
  header.write("ustar  \0", 257, "latin1");
  const body = Buffer.alloc(Math.ceil((name.length + 1) / BLOCK) * BLOCK);
  name.copy(body);
  return Buffer.concat([seal(header), body]);
}

/**
 * Reads the tar stream that bsdtar makes of any archive, and passes on the one a container unpacks.
 * Each entry is checked and given the name it will have in the volume, by the same code whether the
 * archive is being looked over or sent: what was accepted is exactly what goes in.
 */
export class ArchiveStream extends Transform {
  readonly content: ArchiveContent = {
    files: 0,
    folders: 0,
    links: 0,
    bytes: 0,
    topFolder: null,
    convertedName: null,
    closed: 0,
  };
  private entries = 0;
  private readonly topNames = new Set<string>();
  private readonly linkNames = new Set<string>();

  private partial: Buffer = Buffer.alloc(0);
  private remaining = 0;
  /** What becomes of the data that follows the last header. */
  private absorb: (data: Buffer) => void = () => {};
  private longFields: Partial<Record<"L" | "K", { size: number; pieces: Buffer[] }>> = {};
  private ended = false;
  private sent = 0;

  constructor(
    private readonly rules: ArchiveRules,
    /** Told how many bytes were passed on. Null only looks the archive over, and passes nothing on. */
    private readonly onSent: ((bytes: number) => void) | null,
  ) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    try {
      this.consume(chunk);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    if (!this.ended || this.remaining > 0 || this.partial.length > 0) {
      callback(new UnsafeArchiveError("This archive could not be read to its end."));
      return;
    }
    if (this.onSent !== null) {
      this.pass(Buffer.alloc(2 * BLOCK));
    }
    callback();
  }

  private pass(data: Buffer): void {
    this.push(data);
    this.sent += data.length;
    this.onSent?.(this.sent);
  }

  private consume(chunk: Buffer): void {
    let data = this.partial.length === 0 ? chunk : Buffer.concat([this.partial, chunk]);
    this.partial = Buffer.alloc(0);
    while (data.length > 0) {
      if (this.remaining > 0) {
        const taken = data.subarray(0, this.remaining);
        this.remaining -= taken.length;
        data = data.subarray(taken.length);
        this.absorb(taken);
      } else if (data.length < BLOCK) {
        this.partial = data;
        return;
      } else {
        this.readHeader(data.subarray(0, BLOCK));
        data = data.subarray(BLOCK);
      }
    }
  }

  private readHeader(header: Buffer): void {
    // The end is marked with empty blocks, and padded with more.
    if (this.ended || header.every((byte) => byte === 0)) {
      this.ended = true;
      return;
    }
    if (header.toString("latin1", 257, 262) !== "ustar") {
      throw new Error("bsdtar did not write a tar archive.");
    }
    const flag = String.fromCharCode(header[156] ?? 0);
    const size = numberIn(header.subarray(124, 136));
    this.remaining = Math.ceil(size / BLOCK) * BLOCK;

    if (flag === "L" || flag === "K") {
      if (size > MAX_LONG_NAME_BYTES) {
        throw new UnsafeArchiveError("This archive has a name that is too long.");
      }
      const pieces: Buffer[] = [];
      this.longFields[flag] = { size, pieces };
      this.absorb = (data) => pieces.push(Buffer.from(data));
      return;
    }

    const name = this.nameIn("L", header.subarray(0, NAME_BYTES));
    const target = this.nameIn("K", header.subarray(157, 157 + NAME_BYTES));
    this.longFields = {};
    const kind = KINDS[flag];
    if (kind === undefined) {
      throw new UnsafeArchiveError(
        `This archive has a special file the panel will not create: ${shown(name)}.`,
      );
    }
    const placed = this.place(name, kind);
    const pointsAt = kind === "hard link" ? this.place(target, "file") : target;
    if (placed === null || pointsAt === null) {
      this.absorb = () => {};
      return;
    }
    this.count(placed, kind, size, modeIn(header));
    if (this.onSent === null) {
      this.absorb = () => {};
      return;
    }
    this.pushHeader(header, kind, placed, pointsAt);
    this.absorb = (data) => this.pass(data);
  }

  private nameIn(flag: "L" | "K", field: Buffer): string {
    const long = this.longFields[flag];
    const bytes = upToNul(long === undefined ? field : Buffer.concat(long.pieces).subarray(0, long.size));
    try {
      return utf8.decode(bytes);
    } catch {
      if (!this.rules.fromZip) {
        throw new UnsafeArchiveError(
          `This archive has a name that is not UTF-8 text: ${shown(bytes.toString("latin1"))}. Rename that file, then make the archive again.`,
        );
      }
      const name = fromCodePage850(bytes);
      this.content.convertedName ??= name;
      return name;
    }
  }

  /** Where an entry goes in the folder that receives the archive. Null for one that is left out. */
  private place(name: string, kind: Kind): string | null {
    if (isUnsafeEntryName(name)) {
      throw new UnsafeArchiveError(
        `This archive has entries that would escape its folder, such as ${shown(name)}.`,
      );
    }
    const parts = name.split("/").filter((part) => part !== "" && part !== ".");
    const [top] = parts;
    if (top === undefined || top === MAC_FOLDER) {
      return null;
    }
    if (parts.length > MAX_UNPACKED_DEPTH) {
      throw new UnsafeArchiveError("This archive has folders nested deeper than the panel allows.");
    }
    this.noteTop(top, parts.length > 1 || kind === "folder");
    const placed = this.rules.stripTopFolder ? parts.slice(1) : parts;
    if (placed.length === 0) {
      return null;
    }
    const path = placed.join("/");
    if (
      this.linkNames.size > 0 &&
      placed.some((_, depth) => this.linkNames.has(placed.slice(0, depth).join("/")))
    ) {
      throw new UnsafeArchiveError(`This archive writes through one of its own links: ${shown(name)}.`);
    }
    if (kind === "link") {
      this.linkNames.add(path);
    }
    return path;
  }

  private noteTop(top: string, isFolder: boolean): void {
    if (this.topNames.size < 2) {
      // A file at the top counts as a second name: there is then no folder around everything.
      this.topNames.add(top).add(isFolder ? top : `${top}/`);
      const [first = "", second] = this.topNames;
      this.content.topFolder = second === undefined ? first : null;
      if (this.rules.stripTopFolder && second !== undefined) {
        throw new UnsafeArchiveError(
          second === `${first}/`
            ? `This archive has a file at its top, ${shown(first)}, and not one folder to leave out.`
            : `This archive does not have one folder to leave out: it has ${shown(first)} and ${shown(top)} at its top.`,
        );
      }
    }
  }

  private count(name: string, kind: Kind, size: number, mode: number): void {
    const { content } = this;
    this.entries += 1;
    if (this.entries > MAX_UNPACKED_ENTRIES) {
      throw new UnsafeArchiveError(
        `This archive has more than ${MAX_UNPACKED_ENTRIES.toLocaleString("en")} files and folders, which is more than the panel allows.`,
      );
    }
    if (!Number.isSafeInteger(size)) {
      throw new UnsafeArchiveError(`This archive has an invalid size for ${shown(name)}.`);
    }
    if (kind === "folder") {
      content.folders += 1;
    } else if (kind === "link") {
      content.links += 1;
    } else {
      content.files += 1;
    }
    const open = OPEN[kind] ?? 0;
    if ((mode & open) !== open) {
      content.closed += 1;
    }
    content.bytes += size;
    if (content.bytes > this.rules.maxBytes) {
      throw tooLarge(this.rules.maxBytes);
    }
  }

  private pushHeader(original: Buffer, kind: Kind, name: string, target: string): void {
    const header = Buffer.from(original);
    const nameBytes = Buffer.from(kind === "folder" ? `${name}/` : name, "utf8");
    const targetBytes = Buffer.from(target, "utf8");
    if (targetBytes.length > NAME_BYTES) {
      this.pass(longName("K", targetBytes));
    }
    if (nameBytes.length > NAME_BYTES) {
      this.pass(longName("L", nameBytes));
    }
    setField(header, 0, NAME_BYTES, nameBytes);
    setField(header, 157, NAME_BYTES, targetBytes);
    // Some tars close a read-only folder before they have filled it, and no stranger's file gets
    // to run with the rights of its owner.
    const mode = modeIn(original);
    header.write(octal(kind === "folder" ? mode | 0o700 : mode, 8), 100, "latin1");
    this.pass(seal(header));
  }
}

export const tooLarge = (maxBytes: number): UnsafeArchiveError =>
  new UnsafeArchiveError(
    `This archive unpacks to more than the free disk space, of which ${humanSize(maxBytes)} can be used.`,
  );
