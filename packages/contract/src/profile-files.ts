import { parseDocument } from "yaml";

/** A single, bounded document. Neither warnings nor parse errors may quote the input. */
export function parseProfileFile(text: string): unknown {
  if (text.length > 128 * 1024) throw new Error("File too large.");
  try {
    const document = parseDocument(text, { uniqueKeys: true, logLevel: "error", prettyErrors: false });
    if (document.errors.length || document.warnings.length) throw new Error();
    return document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new Error("Invalid profile document.");
  }
}
