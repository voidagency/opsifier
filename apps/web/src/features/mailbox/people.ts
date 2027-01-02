import type { MailAddress } from "@opsifier/contract";

export const personOf = ({ name, address }: MailAddress): string =>
  name === "" || name === address ? address : `${name} <${address}>`;

export const peopleOf = (people: readonly MailAddress[]): string => people.map(personOf).join(", ");

/** Whom the mail server was told to hand it to, and the message doesn't name. */
export function hiddenFrom(
  recipients: readonly string[],
  named: ReadonlyArray<readonly MailAddress[]>,
): string[] {
  const known = new Set(named.flat().map(({ address }) => address.toLowerCase()));
  return recipients.filter((address) => !known.has(address.toLowerCase()));
}
