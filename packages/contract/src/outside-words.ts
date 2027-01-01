import type { OutsideFinding, OutsideSeen } from "./outside-sites";

/**
 * What was seen of a site from outside, in one plain sentence. It is here, and not in the dictionary of an app,
 * because the web app, the command line, the alerts and what is exported for a ticket all say it the same way.
 */

export type OutsideLanguage = "en" | "fr";

type Values = OutsideFinding["params"];
type Sentence = (values: Values, language: OutsideLanguage) => string;

const day = (value: string | number | undefined, language: OutsideLanguage): string => {
  const at = new Date(value ?? Number.NaN);
  return Number.isNaN(at.getTime())
    ? "?"
    : new Intl.DateTimeFormat(language === "fr" ? "fr-FR" : "en-GB", {
        dateStyle: "long",
        timeZone: "UTC",
      }).format(at);
};

/** Why nothing came back, as {@link OutsideFinding} has it in `why`. */
const WHY: Record<OutsideLanguage, Record<string, string>> = {
  en: {
    slow: "it took too long",
    refused: "the connection was refused",
    cut: "the connection was cut",
    no_name: "its name leads nowhere",
    private: "its name leads to a private address",
    failed: "the connection failed",
  },
  fr: {
    slow: "la réponse a trop tardé",
    refused: "la connexion a été refusée",
    cut: "la connexion a été coupée",
    no_name: "son nom ne mène nulle part",
    private: "son nom mène à une adresse privée",
    failed: "la connexion a échoué",
  },
};

const why = ({ why: code }: Values, language: OutsideLanguage): string =>
  WHY[language][String(code)] ?? (WHY[language].failed as string);

const days = ({ days: left }: Values, language: OutsideLanguage): string =>
  `${left} ${language === "fr" ? "jour" : "day"}${Number(left) === 1 || (language === "fr" && Number(left) < 2) ? "" : "s"}`;

/** What a header or a record should have been, for the rules that compare one. */
const wanted = ({ rule, expected }: Values, language: OutsideLanguage): string =>
  language === "fr"
    ? rule === "lacks"
      ? `sans « ${expected} »`
      : `avec « ${expected} »`
    : rule === "lacks"
      ? `without "${expected}"`
      : `with "${expected}"`;

const EN: Record<OutsideSeen, Sentence> = {
  answers: ({ path, status }) => `${path} answers ${status}, as expected.`,
  closed: ({ path, status }) => `${path} is closed: it answers ${status}.`,
  walled: ({ path }) => `${path} is closed: a firewall answers in its place.`,
  goes: ({ path, to }) => `${path} sends visitors to ${to}, as expected.`,
  header_fits: ({ path, name, value }) =>
    value === ""
      ? `${path}: no ${name} header, as expected.`
      : `${path}: ${name} is as expected, "${value}".`,
  to_https: () => "Whoever comes over plain http is sent to https.",
  no_http: () => "Nothing answers over plain http.",
  http_refused: ({ status }) => `Whoever comes over plain http is refused: the site answers ${status}.`,
  certificate_valid: (values, language) =>
    `The certificate is valid until ${day(values.end, language)}, ${days(values, language)} from now. It comes from ${values.issuer}.`,
  record_fits: ({ type, name }) => `${name}: the ${type} record is as expected.`,

  other_status: ({ path, status, expected, to }) =>
    to === undefined
      ? `${path} answers ${status}, and ${expected} was expected.`
      : `${path} sends visitors to ${to} (${status}), and ${expected} was expected.`,
  text_missing: ({ path, text }) => `${path} doesn't say "${text}".`,
  text_found: ({ path, text }) => `${path} says "${text}", which should not be there.`,
  open: ({ path, status }) => `${path} is open: it answers ${status}.`,
  open_elsewhere: ({ path, to, status }) => `${path} is open: it leads to ${to}, which answers ${status}.`,
  other_request: ({ path, status, methods }) =>
    methods === undefined
      ? `${path} is there: it answers ${status}, so it takes another kind of request.`
      : `${path} is there: it answers ${status} to a visit, and takes ${methods}.`,
  goes_elsewhere: ({ path, to, expected }) =>
    `${path} sends visitors to ${to}, and ${expected} was expected.`,
  goes_nowhere: ({ path, status, expected }) =>
    `${path} answers ${status}, and should send visitors to ${expected}.`,
  header_missing: ({ path, name }) => `${path}: the ${name} header is missing.`,
  header_found: ({ path, name, value }) =>
    `${path}: the ${name} header is there, "${value}", and should not be.`,
  header_differs: (values, language) =>
    `${values.path}: ${values.name} is "${values.value}", and was expected ${wanted(values, language)}.`,
  header_version: ({ path, name, value }) => `${path}: the ${name} header gives a version away, "${value}".`,
  stays_on_http: ({ status }) => `Whoever comes over plain http stays there: the site answers ${status}.`,
  to_http: ({ to }) => `Whoever comes over plain http is sent to ${to}, still without https.`,
  certificate_ends: (values, language) =>
    `The certificate ends in ${days(values, language)}, on ${day(values.end, language)}.`,
  certificate_ended: ({ end }, language) =>
    `The certificate ended on ${day(end, language)}: browsers refuse it.`,
  certificate_too_early: ({ start }, language) =>
    `The certificate only starts on ${day(start, language)}: browsers refuse it.`,
  certificate_other_name: ({ names }) =>
    `The certificate is for another name (${names}): browsers refuse it.`,
  certificate_untrusted: ({ issuer }) => `The certificate comes from ${issuer}, which browsers don't trust.`,
  certificate_chain: () =>
    "The certificate comes without the one that links it to its authority: some visitors are refused.",
  record_missing: ({ type, name }) => `${name} has no ${type} record.`,
  record_found: ({ type, name, value }) =>
    `${name} has a ${type} record, "${value}", and should not have one.`,
  record_differs: (values, language) =>
    `${values.name}: the ${values.type} record is "${values.value}", and was expected ${wanted(values, language)}.`,

  site_down: (values, language) =>
    `The site doesn't answer: ${why(values, language)}. Nothing can be said of this.`,
  site_refuses: ({ witness, status }) =>
    `The site answers ${status} for ${witness}, which should open. Nothing can be said of this.`,
  site_certificate: () => "Browsers refuse the certificate of the site. Nothing can be said of this.",
  shut_out: () => "The site stopped answering the panel during the reading. Nothing can be said of this.",
  robot_check: ({ path }) => `${path} shows a page that keeps robots out. Nothing can be said of it.`,
  no_answer: (values, language) => `${values.path} doesn't answer: ${why(values, language)}.`,
  server_error: ({ path, status }) =>
    `${path} answers ${status}, an error of the site. Nothing can be said of it.`,
  leaves_site: ({ path, to }) => `${path} leaves the site, for ${to}. What is there is not looked at.`,
  too_many_hops: ({ path }) => `${path} goes from one address to another without end.`,
  too_large: ({ path, text }) =>
    `${path} is too long to be read to its end, and "${text}" is not in its beginning.`,
  dns_silent: ({ type, name }) => `The DNS didn't answer about the ${type} record of ${name}.`,
  out_of_time: () => "The reading was stopped before this.",
};

const FR: Record<OutsideSeen, Sentence> = {
  answers: ({ path, status }) => `${path} répond ${status}, comme attendu.`,
  closed: ({ path, status }) => `${path} est fermée : elle répond ${status}.`,
  walled: ({ path }) => `${path} est fermée : un pare-feu répond à sa place.`,
  goes: ({ path, to }) => `${path} envoie vers ${to}, comme attendu.`,
  header_fits: ({ path, name, value }) =>
    value === ""
      ? `${path} : pas d'en-tête ${name}, comme attendu.`
      : `${path} : ${name} est comme attendu, « ${value} ».`,
  to_https: () => "Qui arrive en http simple est envoyé vers https.",
  no_http: () => "Rien ne répond en http simple.",
  http_refused: ({ status }) => `Qui arrive en http simple est refusé : le site répond ${status}.`,
  certificate_valid: (values, language) =>
    `Le certificat est valable jusqu'au ${day(values.end, language)}, soit encore ${days(values, language)}. Il vient de ${values.issuer}.`,
  record_fits: ({ type, name }) => `${name} : l'enregistrement ${type} est comme attendu.`,

  other_status: ({ path, status, expected, to }) =>
    to === undefined
      ? `${path} répond ${status}, au lieu de ${expected}.`
      : `${path} envoie vers ${to} (${status}), au lieu de répondre ${expected}.`,
  text_missing: ({ path, text }) => `${path} ne contient pas « ${text} ».`,
  text_found: ({ path, text }) => `${path} contient « ${text} », qui ne devrait pas y être.`,
  open: ({ path, status }) => `${path} est ouverte : elle répond ${status}.`,
  open_elsewhere: ({ path, to, status }) => `${path} est ouverte : elle mène à ${to}, qui répond ${status}.`,
  other_request: ({ path, status, methods }) =>
    methods === undefined
      ? `${path} existe : elle répond ${status}, donc elle accepte une autre sorte de requête.`
      : `${path} existe : elle répond ${status} à une visite, et accepte ${methods}.`,
  goes_elsewhere: ({ path, to, expected }) => `${path} envoie vers ${to}, au lieu de ${expected}.`,
  goes_nowhere: ({ path, status, expected }) =>
    `${path} répond ${status}, au lieu d'envoyer vers ${expected}.`,
  header_missing: ({ path, name }) => `${path} : l'en-tête ${name} manque.`,
  header_found: ({ path, name, value }) =>
    `${path} : l'en-tête ${name} est là, « ${value} », alors qu'il ne devrait pas.`,
  header_differs: (values, language) =>
    `${values.path} : ${values.name} vaut « ${values.value} », on l'attendait ${wanted(values, language)}.`,
  header_version: ({ path, name, value }) => `${path} : l'en-tête ${name} dévoile une version, « ${value} ».`,
  stays_on_http: ({ status }) => `Qui arrive en http simple y reste : le site répond ${status}.`,
  to_http: ({ to }) => `Qui arrive en http simple est envoyé vers ${to}, toujours sans https.`,
  certificate_ends: (values, language) =>
    `Le certificat se termine dans ${days(values, language)}, le ${day(values.end, language)}.`,
  certificate_ended: ({ end }, language) =>
    `Le certificat est terminé depuis le ${day(end, language)} : les navigateurs le refusent.`,
  certificate_too_early: ({ start }, language) =>
    `Le certificat ne commence que le ${day(start, language)} : les navigateurs le refusent.`,
  certificate_other_name: ({ names }) =>
    `Le certificat est fait pour un autre nom (${names}) : les navigateurs le refusent.`,
  certificate_untrusted: ({ issuer }) =>
    `Le certificat vient de ${issuer}, que les navigateurs ne reconnaissent pas.`,
  certificate_chain: () =>
    "Le certificat est servi sans celui qui le relie à son autorité : une partie des visiteurs est refusée.",
  record_missing: ({ type, name }) => `${name} n'a pas d'enregistrement ${type}.`,
  record_found: ({ type, name, value }) =>
    `${name} a un enregistrement ${type}, « ${value} », alors qu'il ne devrait pas.`,
  record_differs: (values, language) =>
    `${values.name} : l'enregistrement ${values.type} vaut « ${values.value} », on l'attendait ${wanted(values, language)}.`,

  site_down: (values, language) =>
    `Le site ne répond pas : ${why(values, language)}. On ne peut rien en dire.`,
  site_refuses: ({ witness, status }) =>
    `Le site répond ${status} pour ${witness}, qui devrait s'ouvrir. On ne peut rien en dire.`,
  site_certificate: () => "Les navigateurs refusent le certificat du site. On ne peut rien en dire.",
  shut_out: () => "Le site a cessé de répondre au panneau pendant la lecture. On ne peut rien en dire.",
  robot_check: ({ path }) => `${path} affiche une page qui écarte les robots. On ne peut rien en dire.`,
  no_answer: (values, language) => `${values.path} ne répond pas : ${why(values, language)}.`,
  server_error: ({ path, status }) =>
    `${path} répond ${status}, une erreur du site. On ne peut rien en dire.`,
  leaves_site: ({ path, to }) => `${path} quitte le site, vers ${to}. La suite n'est pas regardée.`,
  too_many_hops: ({ path }) => `${path} renvoie d'une adresse à l'autre sans fin.`,
  too_large: ({ path, text }) =>
    `${path} est trop longue pour être lue jusqu'au bout, et « ${text} » n'est pas dans son début.`,
  dns_silent: ({ type, name }) => `Le DNS n'a pas répondu sur l'enregistrement ${type} de ${name}.`,
  out_of_time: () => "La lecture a été arrêtée avant ce point.",
};

/** One sentence, that says what was seen and nothing of what to do about it. */
export const describeOutsideFinding = (
  { seen, params }: Pick<OutsideFinding, "seen" | "params">,
  language: OutsideLanguage,
): string => (language === "fr" ? FR : EN)[seen](params, language);
