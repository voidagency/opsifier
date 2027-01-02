import { BlockList, isIP, isIPv6 } from "node:net";
import { mailboxHost } from "@opsifier/contract";
import type { Mention } from "../compose/inspect";

/**
 * The mail servers that the variables of a service name. Only what is sure is taken: a mailbox that answers for
 * the name of something else would cut a service off from it.
 */

const NAMED_AFTER_MAIL = /mail|smtp/i;
/** What says where, and not who writes, with which password or how. */
const SAYS_WHERE = /(?:host(?:name)?|server|relay|smarthost|endpoint|ur[il]|dsn|addr(?:ess)?)s?(?:_?\d+)?$/i;
/** `smtp://user:password@smtp.example.com:587?x=y`, whatever the variable is called. */
const MAIL_URL = /(?<![a-z0-9+.-])(?:[a-z][a-z0-9]{0,20}\+)?smtps?:\/\/([^\s"'/?#]+)/gi;
/** A host that is named after what it does: `smtp.example.com`, `smtp-relay.example.com`, `email-smtp.eu-west-1…`. */
const IS_A_MAIL_SERVER = /^(?:[a-z0-9-]+-)?smtp\d*(?:-[a-z0-9-]+)?\./i;
/** Its service, over the web: nothing can answer in its place without its certificate. */
const WEB_URL = /^https?:\/\//i;

/** What is left of `user:password@host:587`, or of `[2001:db8::25]:587`. */
function bareHost(written: string): string {
  const host = written.slice(written.lastIndexOf("@") + 1);
  return /^\[([^\]]+)\]/.exec(host)?.[1] ?? (isIPv6(host) ? host : host.replace(/:\d{1,5}$/, ""));
}

/** A name with a dot: one without is that of a service of the project, which a copy has as well. */
function asHost(written: string): string[] {
  const host = mailboxHost.safeParse(written.replace(/\.$/, ""));
  return host.success && /\.[a-z]/.test(host.data) ? [host.data] : [];
}

/** Who may come in, or where to listen: no mail is sent there. Only asked of addresses, which say nothing themselves. */
const SAYS_WHO_OR_FROM = /allow|trust|den(?:y|ied)|block|ignore|bind|listen|local/i;
/** The container itself, or nowhere. */
const OWN_ADDRESSES = new BlockList();
OWN_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
OWN_ADDRESSES.addAddress("0.0.0.0", "ipv4");
OWN_ADDRESSES.addAddress("::1", "ipv6");
OWN_ADDRESSES.addAddress("::", "ipv6");

/** A server given by its address in numbers, which no name on a network leads away from. */
function asAddress(written: string, key: string | null): string[] {
  const version = isIP(written);
  return version === 0 ||
    OWN_ADDRESSES.check(written, version === 6 ? "ipv6" : "ipv4") ||
    (key !== null && SAYS_WHO_OR_FROM.test(key))
    ? []
    : [written.toLowerCase()];
}

/** Where the variable has mail sent, whatever is written there. */
function placesOf({ key, value }: Mention): string[] {
  if (WEB_URL.test(value)) {
    return [];
  }
  const inUrls = [...value.matchAll(MAIL_URL)].flatMap(([, authority = ""]) =>
    authority
      .slice(authority.lastIndexOf("@") + 1)
      .split(",")
      .map(bareHost),
  );
  const words = value.length > 2000 || value.includes("://") ? [] : value.split(/[\s,;]+/);
  const isPlace = key !== null && NAMED_AFTER_MAIL.test(key) && SAYS_WHERE.test(key);
  // `MAIL_FROM_ADDRESS=site@example.com` says who writes.
  const plain = words.filter((word) => !word.includes("@")).map(bareHost);
  return [...inUrls, ...plain.filter((host) => isPlace || IS_A_MAIL_SERVER.test(host))];
}

export interface NamedHost {
  host: string;
  /** The variable, by its name: what else it holds is never told. */
  variable: string;
}

/** Each of them once, with the first variable that names it. */
function namedIn(
  mentions: readonly Mention[],
  read: (place: string, key: string | null) => string[],
): NamedHost[] {
  const found = new Map<string, string>();
  for (const mention of mentions) {
    for (const host of placesOf(mention).flatMap((place) => read(place, mention.key))) {
      if (!found.has(host)) {
        found.set(host, mention.key !== null && /^[a-z_][\w.-]*$/i.test(mention.key) ? mention.key : "");
      }
    }
  }
  return [...found].map(([host, variable]) => ({ host, variable }));
}

export const mailHostsIn = (mentions: readonly Mention[]): NamedHost[] => namedIn(mentions, asHost);

/** Those given by their address: what is sent there leaves, whatever a mailbox answers for. */
export const mailAddressesIn = (mentions: readonly Mention[]): NamedHost[] => namedIn(mentions, asAddress);

/** The services of its project that it hands its mail to, among those names. What they do with it is theirs. */
export const mailServicesIn = (mentions: readonly Mention[], names: ReadonlySet<string>): NamedHost[] =>
  namedIn(mentions, (place) => (names.has(place) ? [place] : []));
