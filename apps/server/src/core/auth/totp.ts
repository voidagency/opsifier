import { Secret, TOTP } from "otpauth";

const ISSUER = "Opsifier";
const ALGORITHM = "SHA1";
const DIGITS = 6;
const PERIOD_SECONDS = 30;
/** One step either way tolerates a clock that is up to half a minute off. */
const WINDOW = 1;

export function generateTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

export function buildOtpauthUri(email: string, secret: string): string {
  return new TOTP({
    issuer: ISSUER,
    label: email,
    algorithm: ALGORITHM,
    digits: DIGITS,
    period: PERIOD_SECONDS,
    secret: Secret.fromBase32(secret),
  }).toString();
}

/**
 * Returns the time step `code` belongs to, or null when it is wrong or was already used.
 * `afterStep` is the last step accepted: anything at or before it is a replay.
 */
export function matchTotpStep(
  secret: string,
  code: string,
  options: { now: number; afterStep: number | null },
): number | null {
  const timestamp = options.now;
  const delta = TOTP.validate({
    token: code,
    secret: Secret.fromBase32(secret),
    algorithm: ALGORITHM,
    digits: DIGITS,
    period: PERIOD_SECONDS,
    timestamp,
    window: WINDOW,
    afterCounter: options.afterStep,
  });
  return delta === null ? null : TOTP.counter({ period: PERIOD_SECONDS, timestamp }) + delta;
}

/**
 * When `code` is not valid now, the number of time steps, nearest first, at which it would be:
 * the code of a phone whose clock is that far off. Null when it fits no step within `maxSteps`.
 * About one wrong code in three hundred fits some step of twelve hours by chance, so this only
 * explains a refusal: it never lets a code in.
 */
export function clockOffsetSteps(
  secret: string,
  code: string,
  options: { now: number; maxSteps: number },
): number | null {
  if (!/^\d{6}$/.test(code)) {
    return null;
  }
  const totp = new TOTP({
    algorithm: ALGORITHM,
    digits: DIGITS,
    period: PERIOD_SECONDS,
    secret: Secret.fromBase32(secret),
  });
  const counter = TOTP.counter({ period: PERIOD_SECONDS, timestamp: options.now });
  for (let distance = WINDOW + 1; distance <= options.maxSteps; distance++) {
    for (const delta of [distance, -distance]) {
      if (totp.generate({ timestamp: (counter + delta) * PERIOD_SECONDS * 1000 }) === code) {
        return delta;
      }
    }
  }
  return null;
}

/** Twelve hours of steps: a phone set to the wrong time zone or to the wrong half of the day. */
export const CLOCK_OFFSET_MAX_STEPS = (12 * 60 * 60) / PERIOD_SECONDS;

/** « 7 min », « 1 h », « 1 h 30 min »: rounded to the minute, or to five minutes past an hour. */
export function describeClockOffset(steps: number): string {
  const minutes = Math.max(1, Math.round((Math.abs(steps) * PERIOD_SECONDS) / 60));
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const rounded = Math.round(minutes / 5) * 5;
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}
