const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, "0")}\0`;

/** One entry, as Docker would write it. */
export function entry(
  type: string,
  name: string,
  content: Buffer | string = "",
  { size, at = 0, folder = "" }: { size?: Buffer | number; at?: number; folder?: string } = {},
): Buffer {
  const body = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  if (Buffer.isBuffer(size)) {
    size.copy(header, 124);
  } else {
    header.write(octal(size ?? body.length, 12), 124, "ascii");
  }
  header.write(octal(at, 12), 136, "ascii");
  header.write(type, 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  header.write(folder, 345, 155, "utf8");
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

/** What Go writes before an entry whose name or size does not fit in its header. */
export function notes(records: Record<string, string>): Buffer {
  const lines = Object.entries(records).map(([key, value]) => {
    const rest = Buffer.byteLength(` ${key}=${value}\n`);
    let length = rest + 1;
    while (rest + String(length).length !== length) {
      length = rest + String(length).length;
    }
    return `${length} ${key}=${value}\n`;
  });
  return entry("x", "PaxHeaders.0/x", lines.join(""));
}

export const END = Buffer.alloc(1024);
