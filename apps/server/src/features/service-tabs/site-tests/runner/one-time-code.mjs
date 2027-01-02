/** The codes an authenticator app shows, from the key it was given (RFC 6238). */
import { createHmac } from "node:crypto";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function bytesOf(key) {
  let bits = "";
  for (const letter of key.toUpperCase().replace(/[\s=-]/g, "")) {
    const value = LETTERS.indexOf(letter);
    if (value === -1) {
      throw new Error(
        "The key of the authenticator is not one: it has letters from A to Z and digits from 2 to 7.",
      );
    }
    bits += value.toString(2).padStart(5, "0");
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
}

/** A key as it is typed in by hand, or the address that the picture of an authenticator holds. */
export function authenticator(secret) {
  const settings = { key: secret, digits: 6, period: 30, algorithm: "sha1" };
  if (/^otpauth:\/\//i.test(secret)) {
    const asked = new URL(secret).searchParams;
    settings.key = asked.get("secret") ?? "";
    settings.digits = Number(asked.get("digits") ?? 6);
    settings.period = Number(asked.get("period") ?? 30);
    settings.algorithm = (asked.get("algorithm") ?? "sha1").toLowerCase();
  }
  const key = bytesOf(settings.key);
  const codeAt = (step) => {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac(settings.algorithm, key).update(counter).digest();
    const at = digest[digest.length - 1] & 0xf;
    const number = (digest.readUInt32BE(at) & 0x7fffffff) % 10 ** settings.digits;
    return String(number).padStart(settings.digits, "0");
  };
  const stepOf = (now) => Math.floor(now / 1000 / settings.period);
  return {
    codeAt: (now) => codeAt(stepOf(now)),
    /** A code that is none of those a site could accept now, a few minutes early or late. */
    wrongAt(now) {
      const good = new Set();
      for (let step = stepOf(now) - 20; step <= stepOf(now) + 20; step += 1) {
        good.add(codeAt(step));
      }
      let wrong = 0;
      while (good.has(String(wrong).padStart(settings.digits, "0"))) {
        wrong += 1;
      }
      return String(wrong).padStart(settings.digits, "0");
    },
    /** How long the code of now still has, so that none is typed as it runs out. */
    leftAt: (now) => settings.period * 1000 - (now % (settings.period * 1000)),
  };
}
