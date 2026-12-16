/**
 * An address the way Git hosts hand it out: as a whole command, or with the account it was copied from
 * in front of the host. The account's access goes in its own field, never in the address.
 */
export function pastedAddress(value: string): string {
  return value
    .trim()
    .replace(/^git\s+clone\s+/, "")
    .replace(/^(https:\/\/)[^/@]*@/i, "$1");
}
