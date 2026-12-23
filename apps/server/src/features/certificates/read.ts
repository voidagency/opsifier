import { createPrivateKey, type KeyObject, X509Certificate } from "node:crypto";
import { type CertificateWarning, type ImportCertificateRequest, isValidHostname } from "@opsifier/contract";
import { type AppError, badRequest } from "../../core/errors";

/** A certificate somebody brought, as the proxy is given it. */
export interface ReadCertificate {
  /** In PEM: the certificate, then those that lead to its authority. */
  chain: string;
  /** PKCS #8, in PEM. */
  key: string;
  /** Its main name first. */
  names: string[];
  issuer: string | null;
  notBefore: Date;
  notAfter: Date;
  warnings: CertificateWarning[];
}

/** Nothing renews one of these, so its end is worth a word this long before. */
export const IMPORT_ENDS_SOON_MS = 30 * 24 * 3600 * 1000;

const refusal = (field: "certificate" | "key", code: string, message: string): AppError =>
  badRequest(code, message, { [field]: message });

interface Block {
  /** What it says it is, such as `CERTIFICATE`. */
  label: string;
  /** Null when the text stops before its end. */
  body: string | null;
}

/** What a text in PEM holds, whatever else is written around it. */
function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  let open: { label: string; from: number } | null = null;
  for (const mark of text.matchAll(/-----(BEGIN|END) ([A-Z0-9 ]+)-----/g)) {
    const [whole, side, label = ""] = mark;
    if (open !== null) {
      const ends = side === "END" && label === open.label;
      blocks.push({ label: open.label, body: ends ? text.slice(open.from, mark.index) : null });
      open = null;
    }
    if (side === "BEGIN") {
      open = { label, from: mark.index + whole.length };
    }
  }
  return open === null ? blocks : [...blocks, { label: open.label, body: null }];
}

const derOf = (body: string): Buffer => Buffer.from(body.replace(/\s+/g, ""), "base64");

const isCertificate = ({ label }: Block): boolean => label === "CERTIFICATE" || label === "X509 CERTIFICATE";
const isPrivateKey = ({ label }: Block): boolean => label.endsWith("PRIVATE KEY");

function readCertificates(text: string): X509Certificate[] {
  // A .p7b file can stand between such marks as well, and is no more read than one that doesn't.
  const blocks = blocksOf(text).filter(({ label }) => label !== "PKCS7");
  if (blocks.length === 0) {
    throw refusal(
      "certificate",
      "certificate_not_pem",
      "Paste the certificate as PEM text, which starts with -----BEGIN CERTIFICATE-----. A .pfx, .p12, .p7b or .der file has to be converted first.",
    );
  }
  if (blocks.some(isPrivateKey)) {
    throw refusal(
      "certificate",
      "certificate_holds_key",
      "There is a private key in this field. Paste it in the other one, and only the certificates here.",
    );
  }
  const own = blocks.filter(isCertificate);
  if (own.length === 0) {
    throw refusal(
      "certificate",
      "certificate_missing",
      "There is no certificate in this text. Take the file the authority gave you, not the request (CSR) you gave it.",
    );
  }
  return own.map(({ body }) => {
    try {
      return new X509Certificate(derOf(body ?? ""));
    } catch {
      throw refusal(
        "certificate",
        "certificate_unreadable",
        "A certificate in this text is cut short or damaged. Copy the whole file again.",
      );
    }
  });
}

/** How each kind of private key is written inside its block. */
const KEY_FORMATS: Readonly<Record<string, "pkcs8" | "pkcs1" | "sec1">> = {
  "PRIVATE KEY": "pkcs8",
  "RSA PRIVATE KEY": "pkcs1",
  "EC PRIVATE KEY": "sec1",
};
const MIN_RSA_BITS = 2048;
const EC_CURVES: ReadonlySet<string | undefined> = new Set(["prime256v1", "secp384r1"]);

/** The proxy could serve a few more kinds, which browsers refuse. */
function isAccepted({ asymmetricKeyType: type, asymmetricKeyDetails: details }: KeyObject): boolean {
  return type === "rsa"
    ? (details?.modulusLength ?? 0) >= MIN_RSA_BITS
    : type === "ec" && EC_CURVES.has(details?.namedCurve);
}

function openKey(der: Buffer, type: "pkcs8" | "pkcs1" | "sec1"): KeyObject {
  try {
    return createPrivateKey({ key: der, format: "der", type });
  } catch {
    // What OpenSSL says of it goes no further: nothing of a private key does.
    throw refusal(
      "key",
      "certificate_key_unreadable",
      "This private key is cut short or damaged. Copy the whole file again.",
    );
  }
}

function readKey(text: string): KeyObject {
  const blocks = blocksOf(text);
  if (blocks.length === 0) {
    throw refusal(
      "key",
      "certificate_key_not_pem",
      "Paste the private key as PEM text, which starts with -----BEGIN PRIVATE KEY-----.",
    );
  }
  const block = blocks.find(isPrivateKey);
  if (block === undefined) {
    throw blocks.some(isCertificate)
      ? refusal(
          "key",
          "certificate_key_is_certificate",
          "This is a certificate. Paste it in the other field, and its private key here.",
        )
      : refusal(
          "key",
          "certificate_key_missing",
          "There is no private key in this text. Take the file that was made along with the certificate request.",
        );
  }
  const { label, body } = block;
  if (label === "ENCRYPTED PRIVATE KEY" || /Proc-Type:[^\n]*ENCRYPTED/.test(body ?? "")) {
    throw refusal(
      "key",
      "certificate_key_encrypted",
      "This private key is protected by a password. Take it off with: openssl pkey -in key.pem -out key-plain.pem",
    );
  }
  const type = KEY_FORMATS[label];
  const key = type === undefined ? null : openKey(derOf(body ?? ""), type);
  if (key === null || !isAccepted(key)) {
    throw refusal(
      "key",
      "certificate_key_unsupported",
      "Browsers don't accept this kind of key. Use RSA from 2048 bits, or EC on the P-256 or P-384 curve.",
    );
  }
  return key;
}

function isSignedBy(certificate: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return certificate.checkIssued(issuer) && certificate.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

const isSelfSigned = (certificate: X509Certificate): boolean => isSignedBy(certificate, certificate);

const endOf = (certificate: X509Certificate): number => new Date(certificate.validTo).getTime();

/** The certificate, each time followed by the one that signed it. What it does not lead to is left out. */
function chainOf(leaf: X509Certificate, given: readonly X509Certificate[]): X509Certificate[] {
  const chain = [leaf];
  for (;;) {
    const last = chain.at(-1) as X509Certificate;
    const issuer = isSelfSigned(last)
      ? undefined
      : given.find((candidate) => !chain.includes(candidate) && isSignedBy(last, candidate));
    if (issuer === undefined) {
      return chain;
    }
    chain.push(issuer);
  }
}

const isServedName = (name: string): boolean => isValidHostname(name.replace(/^\*\./, ""));

/**
 * The names it is for, which are those browsers read: its common name only says which comes first. Node
 * writes a comma inside of a name in another way, so one name can't pass for several.
 */
function namesOf(certificate: X509Certificate): string[] {
  const names = (certificate.subjectAltName ?? "")
    .split(", ")
    .filter((entry) => entry.startsWith("DNS:"))
    .map((entry) => entry.slice("DNS:".length).toLowerCase())
    .filter(isServedName);
  const common = certificate.subject
    .split("\n")
    .filter((line) => line.startsWith("CN="))
    .map((line) => line.slice("CN=".length).toLowerCase());
  return [...new Set([...names.filter((name) => common.includes(name)), ...names])];
}

/** Who signed it, as a person knows them. */
export const issuerOf = (certificate: X509Certificate): string | null =>
  certificate.issuer
    .split("\n")
    .find((line) => line.startsWith("O=") || line.startsWith("CN="))
    ?.replace(/^(O|CN)=/, "") ?? null;

function warningsOf(chain: readonly X509Certificate[], now: number): CertificateWarning[] {
  const leaf = chain[0] as X509Certificate;
  const warnings: CertificateWarning[] = [];
  if (isSelfSigned(leaf)) {
    warnings.push("self_signed");
  } else if (chain.length === 1) {
    warnings.push("intermediate_missing");
  }
  if (new Date(leaf.validFrom).getTime() > now) {
    warnings.push("not_yet_valid");
  }
  if (endOf(leaf) - now <= IMPORT_ENDS_SOON_MS) {
    warnings.push("expires_soon");
  }
  return warnings;
}

/**
 * Reads what somebody pasted, or refuses it with what to do about it. The proxy is given what was read,
 * written again, and nothing else that was in the text.
 */
export function readCertificate(request: ImportCertificateRequest, now: number): ReadCertificate {
  const given = readCertificates(request.certificate).sort((a, b) => endOf(b) - endOf(a));
  const key = readKey(request.key);
  const leaf = given.find((one) => one.checkPrivateKey(key));
  if (leaf === undefined) {
    throw refusal(
      "key",
      "certificate_key_mismatch",
      "This private key is not the one of the certificate. Take the one it was requested with.",
    );
  }
  if (endOf(leaf) <= now) {
    throw refusal(
      "certificate",
      "certificate_expired",
      "This certificate has expired, and browsers refuse it. Import the one that renews it.",
    );
  }
  const names = namesOf(leaf);
  if (names.length === 0) {
    throw refusal(
      "certificate",
      "certificate_without_names",
      "No DNS name such as shop.example is among this certificate's alternative names (SAN), the only ones browsers read. Ask the authority for one that lists the site's names there.",
    );
  }
  // Browsers refuse an intermediate that has ended, so it is as good as left out.
  const chain = chainOf(
    leaf,
    given.filter((one) => endOf(one) > now),
  );
  return {
    chain: chain.map((one) => one.toString()).join(""),
    key: key.export({ type: "pkcs8", format: "pem" }).toString(),
    names,
    issuer: issuerOf(leaf),
    notBefore: new Date(leaf.validFrom),
    notAfter: new Date(leaf.validTo),
    warnings: warningsOf(chain, now),
  };
}
