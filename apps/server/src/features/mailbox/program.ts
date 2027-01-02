import { readFileSync } from "node:fs";

/** What runs in a mailbox. It comes with the panel, and each deployment of a mailbox has the one of that day. */
export const CATCHER_PROGRAM = readFileSync(new URL("./runner/catcher.mjs", import.meta.url), "utf8");
