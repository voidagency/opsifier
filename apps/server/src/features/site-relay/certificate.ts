import { generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";

/**
 * Self-signed certificates for two servers that know each other: each is given the other's and trusts
 * nothing else. Node can read an X.509 certificate and not make one, so the little there is to write of
 * one is written here.
 */
export interface KeyAndCertificate {
  /** PKCS #8, in PEM. */
  key: string;
  certificate: string;
}

const SEQUENCE = 0x30;
const SET = 0x31;
const INTEGER = 0x02;
const BIT_STRING = 0x03;
const OCTET_STRING = 0x04;
const OID = 0x06;
const UTF8_STRING = 0x0c;
const BOOLEAN = 0x01;
const UTC_TIME = 0x17;
const GENERALIZED_TIME = 0x18;
const VERSION = 0xa0;
const EXTENSIONS = 0xa3;
const DNS_NAME = 0x82;

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  let length: number[] = [body.length];
  if (body.length > 0x7f) {
    const bytes = body.length > 0xff ? [body.length >> 8, body.length & 0xff] : [body.length];
    length = [0x80 | bytes.length, ...bytes];
  }
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const oid = (hex: string): Buffer => der(OID, Buffer.from(hex, "hex"));
const ECDSA_WITH_SHA256 = der(SEQUENCE, oid("2a8648ce3d040302"));
const COMMON_NAME = oid("550403");
const BASIC_CONSTRAINTS = oid("551d13");
const SUBJECT_ALT_NAME = oid("551d11");
const TRUE = der(BOOLEAN, Buffer.from([0xff]));

/**
 * The two ends hold each other's certificate until one of them makes a new one, so dates have no say in
 * whether it is the right one: it began long ago, whatever the clock of either server says, and never ends.
 */
const VALIDITY = der(
  SEQUENCE,
  der(UTC_TIME, Buffer.from("200101000000Z")),
  der(GENERALIZED_TIME, Buffer.from("99991231235959Z")),
);

const extension = (id: Buffer, critical: boolean, value: Buffer): Buffer =>
  der(SEQUENCE, id, ...(critical ? [TRUE] : []), der(OCTET_STRING, value));

/** A positive number, so its first bit is never set, and never a leading zero either. */
function serialNumber(): Buffer {
  const bytes = randomBytes(16);
  bytes[0] = ((bytes[0] as number) & 0x7f) | 0x40;
  return der(INTEGER, bytes);
}

const pem = (label: string, body: Buffer): string =>
  `-----BEGIN ${label}-----\n${(body.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END ${label}-----\n`;

/** A new key, and a certificate for `name` that it signs itself. */
export function selfSigned(name: string): KeyAndCertificate {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const subject = der(SEQUENCE, der(SET, der(SEQUENCE, COMMON_NAME, der(UTF8_STRING, Buffer.from(name)))));
  const body = der(
    SEQUENCE,
    der(VERSION, der(INTEGER, Buffer.from([2]))),
    serialNumber(),
    ECDSA_WITH_SHA256,
    subject,
    VALIDITY,
    subject,
    publicKey.export({ type: "spki", format: "der" }),
    der(
      EXTENSIONS,
      der(
        SEQUENCE,
        extension(BASIC_CONSTRAINTS, true, der(SEQUENCE, TRUE)),
        extension(SUBJECT_ALT_NAME, false, der(SEQUENCE, der(DNS_NAME, Buffer.from(name)))),
      ),
    ),
  );
  const signature = der(BIT_STRING, Buffer.from([0]), sign("sha256", body, privateKey));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certificate: pem("CERTIFICATE", der(SEQUENCE, body, ECDSA_WITH_SHA256, signature)),
  };
}

/** The certificate another server sent, as a proxy will read it. Null for anything else. */
export function readRelayCertificate(sent: string | null): string | null {
  try {
    return sent === null ? null : new X509Certificate(sent).toString();
  } catch {
    return null;
  }
}
