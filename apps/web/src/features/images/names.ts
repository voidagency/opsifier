import { imageTagName } from "@opsifier/contract";

/** The names somebody typed, separated by spaces or commas: no name holds either. */
export const namesIn = (text: string): string[] => text.split(/[\s,]+/).filter((name) => name !== "");

export const areNames = (text: string): boolean =>
  namesIn(text).every((name) => imageTagName.safeParse(name).success);
