import type { Processor } from "./kinds";

/** How every program of Linux begins. */
const MAGIC = 0x7f454c46;
/** Where a program says what it is made for, and how much of it has to be read for that. */
const MACHINE_AT = 18;
export const HEAD_BYTES = 64;

const MACHINES: Readonly<Record<Processor, number>> = { amd64: 62, arm64: 183 };

/**
 * What a program is made for, from how its file begins. `other` is a processor no server of the panel has, and
 * null a file that is no program.
 */
export function machineOf(head: Buffer): Processor | "other" | null {
  if (head.length < MACHINE_AT + 2 || head.readUInt32BE(0) !== MAGIC) {
    return null;
  }
  const isBigEndian = head[5] === 2;
  const machine = isBigEndian ? head.readUInt16BE(MACHINE_AT) : head.readUInt16LE(MACHINE_AT);
  return (
    (Object.keys(MACHINES) as Processor[]).find((processor) => MACHINES[processor] === machine) ?? "other"
  );
}

/** `exit(0)`, in the language of each processor. */
const EXIT: Readonly<Record<Processor, string>> = {
  amd64: "31ff" + "b83c000000" + "0f05",
  arm64: "000080d2" + "a80b80d2" + "010000d4",
};
/** Where Linux puts a program that doesn't choose for itself. */
const LOADED_AT = 0x400000n;
const HEADER_BYTES = 64;
const SEGMENT_BYTES = 56;

/**
 * The smallest program there is for a processor: it ends at once, and well. A server that can run it can run
 * the others made for that processor.
 */
export function smallestProgram(processor: Processor): Buffer {
  const code = Buffer.from(EXIT[processor], "hex");
  const start = HEADER_BYTES + SEGMENT_BYTES;
  const program = Buffer.alloc(start + code.length);
  // 64 bits, little-endian, version 1.
  program.write("7f454c46020101", 0, "hex");
  program.writeUInt16LE(2, 16);
  program.writeUInt16LE(MACHINES[processor], MACHINE_AT);
  program.writeUInt32LE(1, 20);
  program.writeBigUInt64LE(LOADED_AT + BigInt(start), 24);
  program.writeBigUInt64LE(BigInt(HEADER_BYTES), 32);
  program.writeUInt16LE(HEADER_BYTES, 52);
  program.writeUInt16LE(SEGMENT_BYTES, 54);
  program.writeUInt16LE(1, 56);
  // All of it is loaded as it is, to be read and run.
  program.writeUInt32LE(1, HEADER_BYTES);
  program.writeUInt32LE(5, HEADER_BYTES + 4);
  program.writeBigUInt64LE(LOADED_AT, HEADER_BYTES + 16);
  program.writeBigUInt64LE(LOADED_AT, HEADER_BYTES + 24);
  program.writeBigUInt64LE(BigInt(program.length), HEADER_BYTES + 32);
  program.writeBigUInt64LE(BigInt(program.length), HEADER_BYTES + 40);
  // The largest page a kernel for these processors uses.
  program.writeBigUInt64LE(0x10000n, HEADER_BYTES + 48);
  code.copy(program, start);
  return program;
}
