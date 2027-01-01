/** Words of `opsifier outside count`. What a count found is said by the contract, the same everywhere. */

export const outsideLogsEn = {
  "flag.outsideDay": "One day to count, such as 2026-12-31",
  "flag.outsideFrom": "Where to begin: a day, or a moment such as 2026-12-31T08:00:00Z",
  "flag.outsideUntil": "Where to end: a day, counted to its end, or a moment",
  "flag.outsideZone": "Whose days these are, such as Europe/Paris. UTC when not given",
  "flag.outsidePath": "Addresses to count one by one, with commas between them. /shop/* is all that begin so",
  "flag.outsideAgent": "Only what gives this in its name, such as Googlebot",
  "flag.outsideExcept": "Moments to leave out, such as 2026-12-31T08:00:00Z/2026-12-31T08:10:00Z",
  "flag.outsideCsv": "Print the numbers as CSV, one a line, for a spreadsheet",
  "empty.outsideCounts": "Nothing of the access log of {name} was counted yet.",
  "usage.outsideDay": "Say which days to count: --day 2026-12-31, or --from and --until.",
  "usage.outsideDayOrSpan":
    "--day is one whole day, and --from and --until are others: keep one way to say it.",
  "usage.outsideExcept": "{value} is no moment to leave out: write its beginning, a slash, then its end.",
  "usage.outsideCsv": "--csv prints the numbers of a count that is over: add --wait.",
  "outside.col.day": "DAY",
  "outside.col.address": "ADDRESS",
  "outside.col.missing": "NOT FOUND",
  "outside.col.times": "TIMES",
  "outside.othersMissing": "(others)",
  "outside.countQueued": "{target}: counting what its access log says, action {action} ({status}).",
  "outside.countFollowing":
    "{name}: the program on its server comes by once a minute, then reads the log there. Action {action}.",
  "outside.noSuchCount": "{name} has no count {count}. Its counts: opsifier outside counts",
} as const;

export const outsideLogsFr: Record<keyof typeof outsideLogsEn, string> = {
  "flag.outsideDay": "Un jour à compter, comme 2026-12-31",
  "flag.outsideFrom": "Où commencer : un jour, ou un instant comme 2026-12-31T08:00:00Z",
  "flag.outsideUntil": "Où finir : un jour, compté jusqu'à sa fin, ou un instant",
  "flag.outsideZone": "Le fuseau horaire de ces jours, comme Europe/Paris. UTC par défaut",
  "flag.outsidePath":
    "Les adresses à compter une à une, séparées par des virgules. /shop/* vaut pour toutes celles qui commencent ainsi",
  "flag.outsideAgent": "Seulement ce qui porte ceci dans son nom, comme Googlebot",
  "flag.outsideExcept": "Les moments à ne pas compter, comme 2026-12-31T08:00:00Z/2026-12-31T08:10:00Z",
  "flag.outsideCsv": "Écrire les nombres en CSV, un par ligne, pour un tableur",
  "empty.outsideCounts": "Rien n'a encore été compté dans le journal d'accès de {name}.",
  "usage.outsideDay": "Dites quels jours compter : --day 2026-12-31, ou --from et --until.",
  "usage.outsideDayOrSpan":
    "--day est un jour entier, --from et --until en disent d'autres : gardez une seule façon de le dire.",
  "usage.outsideExcept":
    "{value} n'est pas un moment à laisser de côté : écrivez son début, une barre oblique, puis sa fin.",
  "usage.outsideCsv": "--csv écrit les nombres d'un relevé fini : ajoutez --wait.",
  "outside.col.day": "JOUR",
  "outside.col.address": "ADRESSE",
  "outside.col.missing": "INTROUVABLE",
  "outside.col.times": "FOIS",
  "outside.othersMissing": "(autres)",
  "outside.countQueued": "{target} : relevé de son journal d'accès, action {action} ({status}).",
  "outside.countFollowing":
    "{name} : le programme de son serveur passe une fois par minute, puis y lit le journal. Action {action}.",
  "outside.noSuchCount": "{name} n'a pas de relevé {count}. Ses relevés : opsifier outside counts",
};
