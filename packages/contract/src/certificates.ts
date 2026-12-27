import { z } from "zod";
import { actionEntry } from "./actions";

export const certificateState = z.enum(["valid", "expiring", "expired", "unreadable"]);
export type CertificateState = z.infer<typeof certificateState>;

export const certificate = z.object({
  id: z.string(),
  domain: z.string(),
  sans: z.array(z.string()),
  resolver: z.string(),
  issuer: z.string().nullable(),
  notBefore: z.iso.datetime().nullable(),
  notAfter: z.iso.datetime().nullable(),
  state: certificateState,
  /** Brought by an administrator, so nothing renews it. Left out by a server older than imports. */
  imported: z.boolean().default(false),
  /** Asked for by another server and handed to this one, which asks for its own before this one ends. */
  handed: z.boolean().default(false),
});
export type Certificate = z.infer<typeof certificate>;

/** GET /api/v1/certificates */
export const certificateList = z.object({ certificates: z.array(certificate) });
export type CertificateList = z.infer<typeof certificateList>;

export const MAX_CERTIFICATE_CHARS = 64 * 1024;
export const MAX_CERTIFICATE_KEY_CHARS = 16 * 1024;

/** POST /api/v1/certificates/check and POST /api/v1/certificates: both in PEM. */
export const importCertificateRequest = z.strictObject({
  /** The certificate and those that lead to its authority, in any order. */
  certificate: z.string().min(1, "Required").max(MAX_CERTIFICATE_CHARS, "This is too long"),
  key: z.string().min(1, "Required").max(MAX_CERTIFICATE_KEY_CHARS, "This is too long"),
});
export type ImportCertificateRequest = z.infer<typeof importCertificateRequest>;

/** What is worth a word before importing one, and does not stand in the way. */
export const certificateWarning = z.enum([
  /** Nothing but the certificate itself was given. */
  "intermediate_missing",
  "expires_soon",
  "not_yet_valid",
  "self_signed",
]);
export type CertificateWarning = z.infer<typeof certificateWarning>;

const heldCertificate = certificate.pick({ id: true, domain: true, sans: true, notAfter: true });

/** What POST /api/v1/certificates/check read, and what importing it would do. */
export const certificateCheck = z.object({
  /** Its main name first. */
  names: z.array(z.string()).min(1),
  issuer: z.string().nullable(),
  notBefore: z.iso.datetime(),
  notAfter: z.iso.datetime(),
  warnings: z.array(certificateWarning),
  /** Imported before, and this one has every name of theirs: they go. */
  replaces: z.array(heldCertificate),
  /** Imported before, with some names in common: they stay, and may go on being served for these. */
  overlaps: z.array(heldCertificate.extend({ common: z.array(z.string()) })),
  /** The proxy's own for the same names: they go, so that this one is served. */
  takesOver: z.array(
    heldCertificate.extend({
      /** The names this one doesn't have, for which the proxy asks for a certificate again. */
      left: z.array(z.string()),
    }),
  ),
  /** The proxy only lets go of one of its own by restarting, which cuts every site for a few seconds. */
  restartsProxy: z.boolean(),
});
export type CertificateCheck = z.infer<typeof certificateCheck>;

/** What POST /api/v1/certificates did. */
export const importedCertificate = z.object({
  certificate,
  /** The Action restarting the proxy. Null when it had none of its own to let go of. */
  restart: actionEntry.nullable(),
});
export type ImportedCertificate = z.infer<typeof importedCertificate>;

export const certificatePath = z.object({ id: z.string().regex(/^[0-9a-f]{16,64}$/, "Invalid id") });

/** DELETE /api/v1/certificates/{id}: the certificate's main domain, typed again. */
export const deleteCertificateRequest = z.strictObject({ confirm: z.string().min(1, "Required") });
export type DeleteCertificateRequest = z.infer<typeof deleteCertificateRequest>;
