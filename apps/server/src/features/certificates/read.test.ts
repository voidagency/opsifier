import { createPrivateKey, X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AppError } from "../../core/errors";
import { readCertificate } from "./read";
import { makeAuthority, makeCertificate, type TestCertificate, type TestCertificateOptions } from "./testing";

const DAY = 24 * 3600 * 1000;
const now = Date.now();
const { root, intermediate } = makeAuthority();

const issue = (options: TestCertificateOptions = {}): TestCertificate =>
  makeCertificate({ names: ["shop.example"], by: intermediate, ...options });

/** The certificate with its intermediate, as an authority hands it over, and its key. */
const fileOf = (own: TestCertificate) => ({
  certificate: own.certificate + intermediate.certificate,
  key: own.key,
});

/** The same intermediate, made again by its authority with other dates. */
const remade = (notBefore: number, notAfter: number): TestCertificate =>
  makeCertificate({
    commonName: "Example Authority",
    authority: true,
    by: root,
    keys: intermediate.keys,
    notBefore,
    notAfter,
  });

const read = (request: { certificate: string; key: string }) => readCertificate(request, now);

function refusalOf(request: { certificate: string; key: string }): AppError {
  try {
    read(request);
  } catch (error) {
    if (error instanceof AppError) {
      return error;
    }
    throw error;
  }
  throw new Error("It was not refused.");
}

describe("what is read of a certificate", () => {
  it("is who it is for, who signed it and how long it lasts", () => {
    const own = issue({
      names: ["www.shop.example", "shop.example", "*.shop.example"],
      commonName: "shop.example",
      notBefore: now - 10 * DAY,
      notAfter: now + 80 * DAY,
    });
    const { names, issuer, notBefore, notAfter, warnings } = read(fileOf(own));
    expect(names).toEqual(["shop.example", "www.shop.example", "*.shop.example"]);
    expect(issuer).toBe("Example Authority");
    expect(Math.abs(notBefore.getTime() - (now - 10 * DAY))).toBeLessThan(1000);
    expect(Math.abs(notAfter.getTime() - (now + 80 * DAY))).toBeLessThan(1000);
    expect(warnings).toEqual([]);
  });

  it("only counts the names a site can have, in lower case", () => {
    const own = issue({
      names: [
        "Shop.EXAMPLE",
        "shop.example",
        "*.*.shop.example",
        "a_b.shop.example",
        "intranet",
        "192.0.2.7",
      ],
      commonName: "other.example",
    });
    expect(read(fileOf(own)).names).toEqual(["shop.example"]);
  });

  it("is not taken in by a name that looks like a list of names", () => {
    const own = issue({ names: ["shop.example", "a, DNS:bank.example", 'b", DNS:bank.example, "c'] });
    expect(read(fileOf(own)).names).toEqual(["shop.example"]);
  });

  it("is put in order, from the certificate up, without what it does not lead to", () => {
    const own = issue();
    const stranger = makeAuthority("Another Authority");
    const pasted = [root, stranger.intermediate, intermediate, own, stranger.root, intermediate];
    const { chain } = read({
      certificate: pasted.map(({ certificate }) => certificate).join(""),
      key: own.key,
    });
    expect(chain).toBe(own.certificate + intermediate.certificate + root.certificate);
  });

  it("goes by who really signed it, when an authority went by the same name with another key", () => {
    const own = issue();
    const { intermediate: former } = makeAuthority();
    const { chain } = read({
      certificate: former.certificate + own.certificate + intermediate.certificate,
      key: own.key,
    });
    expect(chain).toBe(own.certificate + intermediate.certificate);
  });

  it("goes through the intermediate that ends last, when its authority made it twice", () => {
    const own = issue();
    const later = remade(now - DAY, now + 5000 * DAY);
    for (const bundle of [
      [own, intermediate, later],
      [later, own, intermediate],
    ]) {
      const { chain } = read({
        certificate: bundle.map(({ certificate }) => certificate).join(""),
        key: own.key,
      });
      expect(chain).toBe(own.certificate + later.certificate);
    }
  });

  it("is the certificate of the key when there are several, and the one that ends last", () => {
    const earlier = issue({ notAfter: now + 20 * DAY });
    const renewed = issue({ keys: earlier.keys, notAfter: now + 200 * DAY });
    const other = issue({ names: ["other.example"] });
    const { chain, names } = read({
      certificate: other.certificate + earlier.certificate + renewed.certificate + intermediate.certificate,
      key: earlier.key,
    });
    expect(names).toEqual(["shop.example"]);
    expect(chain).toBe(renewed.certificate + intermediate.certificate);
  });

  it("is written again, without anything else that was in the text", () => {
    const own = issue();
    const { certificate, key } = fileOf(own);
    const result = read({
      certificate: `\uFEFFBag Attributes\r\n    friendlyName: {{ env "HOME" }}\r\n${certificate.replaceAll("\n", "\r\n  ")}`,
      key: `# {{ comment }}\n${key}`,
    });
    expect(result.chain).toBe(certificate);
    expect(result.key).toBe(key);
  });

  it("takes a key in any of the forms they are written in", () => {
    const rsa = issue({ kind: "RSA 2048" });
    const ec = issue({ kind: "P-384" });
    const parameters = "-----BEGIN EC PARAMETERS-----\nBgUrgQQAIg==\n-----END EC PARAMETERS-----\n";
    for (const [own, text] of [
      [rsa, rsa.key],
      [rsa, rsa.keys.privateKey.export({ type: "pkcs1", format: "pem" }).toString()],
      [ec, ec.key],
      [ec, parameters + ec.keys.privateKey.export({ type: "sec1", format: "pem" }).toString()],
      [ec, ec.certificate + ec.key],
    ] as const) {
      const { key, chain } = read({ ...fileOf(own), key: text });
      expect(key).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
      expect(new X509Certificate(chain).checkPrivateKey(createPrivateKey(key))).toBe(true);
    }
  });
});

describe("what is refused", () => {
  const own = issue();
  const good = fileOf(own);
  const sealed = { cipher: "aes-256-cbc", passphrase: "a password" } as const;
  const { privateKey, publicKey } = own.keys;
  const block = (label: string) => `-----BEGIN ${label}-----\nMIIBszCCAVmg\n-----END ${label}-----\n`;

  it.each([
    ["a certificate that is not text in PEM", "certificate", "not_pem", { certificate: "\u0000\u0001PK" }],
    ["a .p7b file", "certificate", "not_pem", { certificate: block("PKCS7") }],
    [
      "a request in place of a certificate",
      "certificate",
      "missing",
      { certificate: block("CERTIFICATE REQUEST") },
    ],
    [
      "a private key with the certificates",
      "certificate",
      "holds_key",
      { certificate: own.certificate + own.key },
    ],
    ["a certificate cut short", "certificate", "unreadable", { certificate: own.certificate.slice(0, 300) }],
    [
      "a damaged one",
      "certificate",
      "unreadable",
      { certificate: good.certificate.replace(/[^-]{40}\n/, "\n") },
    ],
    ["a key that is not text in PEM", "key", "key_not_pem", { key: "secret" }],
    ["a certificate in place of the key", "key", "key_is_certificate", { key: own.certificate }],
    [
      "a public key in place of the key",
      "key",
      "key_missing",
      { key: publicKey.export({ type: "spki", format: "pem" }).toString() },
    ],
    [
      "a key under a password",
      "key",
      "key_encrypted",
      { key: privateKey.export({ type: "pkcs8", format: "pem", ...sealed }).toString() },
    ],
    [
      "a key under a password, in the older form",
      "key",
      "key_encrypted",
      { key: privateKey.export({ type: "sec1", format: "pem", ...sealed }).toString() },
    ],
    ["a key cut short", "key", "key_unreadable", { key: own.key.slice(0, 100) }],
    ["an SSH key", "key", "key_unsupported", { key: block("OPENSSH PRIVATE KEY") }],
    ["a short RSA key", "key", "key_unsupported", fileOf(issue({ kind: "RSA 1024" }))],
    ["a key on another curve", "key", "key_unsupported", fileOf(issue({ kind: "P-521" }))],
    ["an Ed25519 key", "key", "key_unsupported", fileOf(issue({ kind: "Ed25519" }))],
    ["the key of another certificate", "key", "key_mismatch", { key: issue().key }],
    ["a key of another kind", "key", "key_mismatch", { key: issue({ kind: "RSA 2048" }).key }],
    [
      "a certificate that has expired",
      "certificate",
      "expired",
      fileOf(issue({ notBefore: now - 90 * DAY, notAfter: now - DAY })),
    ],
    [
      "one with nothing but a common name",
      "certificate",
      "without_names",
      fileOf(issue({ names: [], commonName: "shop.example" })),
    ],
    ["one for an address", "certificate", "without_names", fileOf(issue({ names: ["192.0.2.7"] }))],
  ] as Array<[string, "certificate" | "key", string, Partial<typeof good>]>)(
    "%s",
    (_what, field, code, given) => {
      const refusal = refusalOf({ ...good, ...given });
      expect(refusal.code).toBe(`certificate_${code}`);
      expect(refusal.status).toBe(400);
      expect(refusal.fields).toEqual({ [field]: refusal.message });
      // Whatever was wrong with it, nothing of a key goes back.
      const written = JSON.stringify([refusal.message, refusal.fields, refusal.params, refusal.stack]);
      for (const line of (given.key ?? own.key).split("\n").filter((one) => /^[\w+/=]{16,}$/.test(one))) {
        expect(written).not.toContain(line);
      }
    },
  );
});

describe("what is worth a word", () => {
  const warningsOf = (own: TestCertificate, certificate = fileOf(own).certificate) =>
    read({ certificate, key: own.key }).warnings;

  it("is an intermediate that was left out, and nothing when it is there", () => {
    const own = issue();
    expect(warningsOf(own)).toEqual([]);
    expect(warningsOf(own, own.certificate)).toEqual(["intermediate_missing"]);
    // The root alone doesn't make up for it: nothing says what is between the two.
    expect(warningsOf(own, own.certificate + root.certificate)).toEqual(["intermediate_missing"]);
  });

  it("is an intermediate that has ended, which is as good as none", () => {
    const own = issue();
    const ended = remade(now - 900 * DAY, now - DAY);
    const { chain, warnings } = read({ certificate: own.certificate + ended.certificate, key: own.key });
    expect(warnings).toEqual(["intermediate_missing"]);
    expect(chain).toBe(own.certificate);
    expect(
      read({ certificate: own.certificate + ended.certificate + intermediate.certificate, key: own.key }),
    ).toMatchObject({ warnings: [], chain: own.certificate + intermediate.certificate });
  });

  it("is nothing for a certificate its authority signed itself", () => {
    const own = issue({ by: root });
    expect(warningsOf(own, root.certificate + own.certificate)).toEqual([]);
  });

  it("is an end within 30 days, a start still to come, and a certificate nobody else signed", () => {
    expect(warningsOf(issue({ notAfter: now + 31 * DAY }))).toEqual([]);
    expect(warningsOf(issue({ notAfter: now + 29 * DAY }))).toEqual(["expires_soon"]);
    expect(warningsOf(issue({ notBefore: now + DAY }))).toEqual(["not_yet_valid"]);
    expect(warningsOf(makeCertificate({ names: ["shop.example"] }))).toEqual(["self_signed"]);
  });
});
