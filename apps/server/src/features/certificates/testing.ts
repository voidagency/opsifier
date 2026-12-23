import { generateKeyPairSync, type KeyPairKeyObjectResult, randomBytes, sign } from "node:crypto";
import { isIPv4 } from "node:net";

const DAY_MS = 24 * 3600 * 1000;

const SEQUENCE = 0x30;
const SET = 0x31;
const BOOLEAN = 0x01;
const INTEGER = 0x02;
const BIT_STRING = 0x03;
const OCTET_STRING = 0x04;
const NULL = 0x05;
const OID = 0x06;
const UTF8_STRING = 0x0c;
const UTC_TIME = 0x17;
const GENERALIZED_TIME = 0x18;
const DNS_NAME = 0x82;
const IP_ADDRESS = 0x87;
const VERSION = 0xa0;
const EXTENSIONS = 0xa3;

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length;
  const length = size < 0x80 ? [size] : size < 0x100 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const oid = (hex: string): Buffer => der(OID, Buffer.from(hex, "hex"));
const TRUE = der(BOOLEAN, Buffer.from([0xff]));

const pem = (label: string, body: Buffer): string =>
  `-----BEGIN ${label}-----\n${(body.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END ${label}-----\n`;

const newKeys = {
  "RSA 1024": () => generateKeyPairSync("rsa", { modulusLength: 1024 }),
  "RSA 2048": () => generateKeyPairSync("rsa", { modulusLength: 2048 }),
  "P-256": () => generateKeyPairSync("ec", { namedCurve: "P-256" }),
  "P-384": () => generateKeyPairSync("ec", { namedCurve: "P-384" }),
  "P-521": () => generateKeyPairSync("ec", { namedCurve: "P-521" }),
  Ed25519: () => generateKeyPairSync("ed25519"),
} satisfies Record<string, () => KeyPairKeyObjectResult>;

export type KeyKind = keyof typeof newKeys;

export interface TestCertificate {
  /** In PEM. */
  certificate: string;
  /** PKCS #8, in PEM. */
  key: string;
  keys: KeyPairKeyObjectResult;
  /** How those it signs name it. */
  subject: Buffer;
}

export interface TestCertificateOptions {
  /** Its DNS names, or addresses. Without any, it only has a common name. */
  names?: readonly string[];
  commonName?: string;
  /** Who signs it. Itself, unless this says otherwise. */
  by?: TestCertificate;
  /** It signs others. */
  authority?: boolean;
  kind?: KeyKind;
  /** The keys of an earlier one, as some renewals keep them. */
  keys?: KeyPairKeyObjectResult;
  notBefore?: Date | number;
  notAfter?: Date | number;
}

function time(at: Date | number): Buffer {
  const text = `${new Date(at).toISOString().replace(/[-:T]|\.\d+Z$/g, "")}Z`;
  return Number(text.slice(0, 4)) < 2050
    ? der(UTC_TIME, Buffer.from(text.slice(2)))
    : der(GENERALIZED_TIME, Buffer.from(text));
}

const nameOf = (commonName: string): Buffer =>
  der(SEQUENCE, der(SET, der(SEQUENCE, oid("550403"), der(UTF8_STRING, Buffer.from(commonName)))));

const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
  der(SEQUENCE, oid(id), ...(critical ? [TRUE] : []), der(OCTET_STRING, value));

/** How a certificate says it was signed, by the kind of key that signed it. */
function signatureWith({ privateKey }: KeyPairKeyObjectResult): {
  algorithm: Buffer;
  of(body: Buffer): Buffer;
} {
  switch (privateKey.asymmetricKeyType) {
    case "rsa":
      return {
        algorithm: der(SEQUENCE, oid("2a864886f70d01010b"), der(NULL)),
        of: (body) => sign("sha256", body, privateKey),
      };
    case "ed25519":
      return { algorithm: der(SEQUENCE, oid("2b6570")), of: (body) => sign(null, body, privateKey) };
    default:
      return {
        algorithm: der(SEQUENCE, oid("2a8648ce3d040302")),
        of: (body) => sign("sha256", body, privateKey),
      };
  }
}

/** A certificate good for 90 days and its key. Node reads them and doesn't write them. */
export function makeCertificate(options: TestCertificateOptions = {}): TestCertificate {
  const { names = [], by, authority = false, notBefore = Date.now() - DAY_MS } = options;
  const { notAfter = Number(notBefore) + 90 * DAY_MS, commonName = names[0] ?? "nobody" } = options;
  const keys = options.keys ?? newKeys[options.kind ?? "P-256"]();
  const subject = nameOf(commonName);
  const { algorithm, of: signatureOf } = signatureWith(by?.keys ?? keys);
  const serial = randomBytes(16);
  serial[0] = 0x40;
  const extensions = [
    ...(authority ? [extension("551d13", true, der(SEQUENCE, TRUE))] : []),
    ...(names.length === 0
      ? []
      : [
          extension(
            "551d11",
            false,
            der(
              SEQUENCE,
              ...names.map((name) =>
                isIPv4(name)
                  ? der(IP_ADDRESS, Buffer.from(name.split(".").map(Number)))
                  : der(DNS_NAME, Buffer.from(name)),
              ),
            ),
          ),
        ]),
  ];
  const body = der(
    SEQUENCE,
    der(VERSION, der(INTEGER, Buffer.from([2]))),
    der(INTEGER, serial),
    algorithm,
    by?.subject ?? subject,
    der(SEQUENCE, time(notBefore), time(notAfter)),
    subject,
    keys.publicKey.export({ type: "spki", format: "der" }),
    ...(extensions.length === 0 ? [] : [der(EXTENSIONS, der(SEQUENCE, ...extensions))]),
  );
  const signature = der(BIT_STRING, Buffer.from([0]), signatureOf(body));
  return {
    certificate: pem("CERTIFICATE", der(SEQUENCE, body, algorithm, signature)),
    key: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    keys,
    subject,
  };
}

/** An authority as most are: a root that signs an intermediate, which signs everything else. */
export function makeAuthority(name = "Example Authority"): {
  root: TestCertificate;
  intermediate: TestCertificate;
} {
  const root = makeCertificate({
    commonName: `${name} Root`,
    authority: true,
    notAfter: Date.now() + 9000 * DAY_MS,
  });
  const intermediate = makeCertificate({
    commonName: name,
    authority: true,
    by: root,
    notAfter: Date.now() + 3000 * DAY_MS,
  });
  return { root, intermediate };
}
