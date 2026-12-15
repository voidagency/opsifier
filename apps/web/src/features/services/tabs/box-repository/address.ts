/** The Git hosts this tab can say where to click on. */
export type GitHost = "github" | "gitlab" | "bitbucket" | "other";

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

export function gitHostOf(address: string): GitHost {
  const [, host = ""] = /^(?:[a-z]+:\/\/)?(?:[^/@]*@)?([^/:]+)/i.exec(address) ?? [];
  const name = host.toLowerCase();
  if (name === "github.com" || name.endsWith(".github.com")) {
    return "github";
  }
  if (name === "bitbucket.org" || name.endsWith(".bitbucket.org")) {
    return "bitbucket";
  }
  return name.includes("gitlab") ? "gitlab" : "other";
}
