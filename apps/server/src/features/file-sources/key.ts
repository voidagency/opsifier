import type { FileSourceSettings } from "@opsifier/contract";

export const FILE_SOURCE_KEY_CONTEXT = "file-source-ssh-key";

/** The two things the key can ask for: what is there, and the files themselves. */
export const KEY_WORDS = { compare: "opsifier-list", copy: "opsifier-send" } as const;
export type TransferKind = keyof typeof KEY_WORDS;

/**
 * Nothing but the command. One by one, and not as `restrict`, which says the same: an SSH server from
 * before 2016 does not know that word, and refuses the whole line for it. Servers that are being left
 * are often that old.
 */
const NOTHING_ELSE = "no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty";

/**
 * What this side's rsync can do, in the form in which it says so to the other one. That one answers with
 * the part it knows, so an older or a newer rsync there reads it as well.
 */
const CAPABILITIES = "e.LsfxCIvu";

/**
 * The line for the other server's `authorized_keys`: the key, and all that it may do. Its own SSH server
 * holds it to that. Whatever is asked with this key, one of two commands runs there, neither with a word
 * of what was asked in it, and both only read the one folder. A key that was put there without the rest of
 * the line is of no use to the panel either, since no shell knows these two words: nobody can leave the
 * limits out and not notice.
 */
export function authorizedKeyLine(
  { sourceFolder }: Pick<FileSourceSettings, "sourceFolder">,
  publicKey: string,
): string {
  const command = [
    "case $SSH_ORIGINAL_COMMAND in",
    `${KEY_WORDS.compare}) n=n;;`,
    `${KEY_WORDS.copy}) n=;;`,
    "*) echo This key only reads one folder, for Opsifier. >&2; exit 64;;",
    "esac;",
    `cd '${sourceFolder}' && exec nice rsync --server --sender -\${n}rt${CAPABILITIES} . .`,
  ].join(" ");
  return `${NOTHING_ELSE},command="${command}" ${publicKey}`;
}
