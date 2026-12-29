export type RedirectExample = "stripWww" | "addWww" | "oldDomain" | "oldPath";

export const REDIRECT_EXAMPLES: readonly RedirectExample[] = ["stripWww", "addWww", "oldDomain", "oldPath"];

/**
 * A rule to start from, already about the name the service answers at: writing one from nothing on a
 * phone's keyboard is a way to get it wrong.
 */
export function redirectExample(kind: RedirectExample, host: string): { regex: string; replacement: string } {
  const bare = host.replace(/^www\./, "");
  const literal = (name: string) => name.replaceAll(".", "\\.");
  switch (kind) {
    case "stripWww":
      return { regex: `^https?://www\\.${literal(bare)}/(.*)`, replacement: `https://${bare}/$1` };
    case "addWww":
      return { regex: `^https?://${literal(bare)}/(.*)`, replacement: `https://www.${bare}/$1` };
    case "oldDomain":
      return { regex: "^https?://old\\.example\\.com/(.*)", replacement: `https://${host}/$1` };
    default:
      return { regex: `^https?://${literal(host)}/old/(.*)`, replacement: `https://${host}/new/$1` };
  }
}
