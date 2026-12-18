/** The texts of the security watch: `opsifier scan history|diff|accept|exceptions` and `opsifier security`. */
export const securityEn = {
  "cmd.security":
    "Show what the security watch found in every project, survey a project now, or list the exceptions",

  "flag.watchSource": "Only what came from this: image, for scans, or dependencies, for a box's packages",
  "flag.watchFrom": "The result to compare from, by its ID. By default, the one before --to",
  "flag.watchTo": "The result to compare, by its ID. By default, the newest",
  "flag.watchReason": "Why it is left out. Kept with the exception, for whoever reads it later",
  "flag.watchUntil":
    "The day the exception ends, such as 2027-03-31, at most a year ahead. The vulnerability counts again after it",
  "flag.watchFalsePositive": "The scanner is wrong about it, rather than a risk accepted",
  "flag.watchPackage": "Only this package, when the advisory concerns several",
  "flag.watchInstalled": "Only this installed version of the package",
  "flag.watchLocation": "Only this place in the image or the box, as history and diff show it",
  "flag.watchAll": "Ended exceptions too",

  "col.date": "DATE",
  "col.source": "SOURCE",
  "col.total": "TOTAL",
  "col.new": "NEW",
  "col.fixed": "FIXED",
  "col.critical": "CRITICAL",
  "col.high": "HIGH",
  "col.medium": "MEDIUM",
  "col.low": "LOW",
  "col.unknown": "UNKNOWN",
  "col.database": "ADVISORIES OF",
  "col.location": "LOCATION",
  "col.until": "UNTIL",
  "col.reason": "REASON",
  "col.open": "OPEN",
  "col.newThisWeek": "NEW THIS WEEK",
  "col.oldest": "OLDEST SINCE",
  "col.lastSurvey": "LAST SURVEY",
  "col.next": "NEXT",

  "watch.source.image": "image",
  "watch.source.dependencies": "packages",
  "watch.partial": "partial",
  "watch.excepted": "left out",
  "watch.kind.false_positive": "false positive",
  "watch.kind.accepted_risk": "risk accepted",
  "watch.state.active": "in force",
  "watch.state.ended": "ended early",
  "watch.state.over": "over",
  "watch.status.running": "under way",
  "watch.status.done": "done",
  "watch.status.failed": "failed",
  "watch.status.cancelled": "cancelled",
  "watch.status.missed": "missed",

  "watch.historyHeading": "{target}: what each scan and each check of packages found, the newest first",
  "watch.historyNone":
    "Nothing is written down for {target} yet: each scan of its image and each check of its packages is. opsifier scan run {target}",
  "watch.historyMore": "Older results are kept: --limit shows more of them, up to 400.",
  "watch.diffNone": "Nothing to compare for {target} yet: opsifier scan run {target}",
  "watch.diffHeading": "{target}, {source}: {from} → {to}",
  "watch.diffFirst": "{target}, {source}: the first result, of {to}. Everything it found counts as new.",
  "watch.diffCounts": "{new} new, {fixed} fixed, {unchanged} unchanged.",
  "watch.diffSame": "Nothing changed since the result before.",
  "watch.diffPartial":
    "Part of what the newer result found was not kept, so nothing missing from it is taken as fixed.",
  "watch.newHeading": "New",
  "watch.fixedHeading": "Fixed",
  "watch.accepted": "Left out of {target} until {date}, {count} in all:",
  "watch.acceptedNote": "Each one counts again after that day, and is announced as new if it is still there.",
  "watch.exceptionsHeading": "Exceptions of {target}: {count}",
  "watch.exceptionsNone":
    "{target} has no exception. opsifier scan accept {target} <advisory> --reason <why> --until <day> makes one.",
  "watch.ended": "Ended: {advisory} counts again for {target} from now.",

  "security.off": "The watch is off: no project is surveyed by itself.",
  "security.settings":
    "Every night between {start} and {end} UTC, one project at a time. Alerts for {severity} and worse. Results kept {days} days.",
  "security.open":
    "Open: {total}. Critical {critical}, high {high}, medium {medium}, low {low}, unknown {unknown}. New this week: {week}. Left out by an exception: {excepted}.",
  "security.oldest": "The oldest one still open was found on {date}.",
  "security.running": "Under way: the survey of {project}, started {date}.",
  "security.heldBack": "Surveys wait: {reason}",
  "security.never": "Never surveyed: {projects}.",
  "security.noProjects": "No project yet.",
  "security.notWatched": "left out",
  "security.ephemeral": "ephemeral, on request",
  "security.lastSurvey": "{status}, {date}",
  "security.never.one": "never",
  "security.project":
    "{project}: the survey is {status}. Open: {total}, of which critical {critical}, high {high}. {new} new, {fixed} fixed since the one before.",
  "security.exceptionsHeading": "Exceptions in force: {count}",
  "security.exceptionsAllHeading": "Exceptions kept: {count}",
  "security.exceptionsNone": "No exception in force.",

  "usage.watchSource": 'Not a source: "{value}". Use image or dependencies.',
  "usage.watchAccept": "Say why with --reason, and until when with --until, such as --until 2027-03-31.",
};

export const securityFr: Record<keyof typeof securityEn, string> = {
  "cmd.security":
    "Afficher ce que la veille de sécurité a trouvé dans chaque projet, relever un projet maintenant, ou lister les exceptions",

  "flag.watchSource":
    "Seulement ce qui vient de là : image, pour les analyses, ou dependencies, pour les paquets d'une box",
  "flag.watchFrom": "Le résultat de départ, par son ID. Par défaut, celui d'avant --to",
  "flag.watchTo": "Le résultat à comparer, par son ID. Par défaut, le plus récent",
  "flag.watchReason": "Pourquoi elle est écartée. Gardé avec l'exception, pour qui la lira plus tard",
  "flag.watchUntil":
    "Le jour où l'exception prend fin, comme 2027-03-31, au plus dans un an. La faille compte de nouveau après",
  "flag.watchFalsePositive": "L'analyseur se trompe sur elle, plutôt qu'un risque accepté",
  "flag.watchPackage": "Seulement ce paquet, quand l'avis en concerne plusieurs",
  "flag.watchInstalled": "Seulement cette version installée du paquet",
  "flag.watchLocation": "Seulement cet endroit de l'image ou de la box, tel que history et diff l'affichent",
  "flag.watchAll": "Les exceptions terminées aussi",

  "col.date": "DATE",
  "col.source": "SOURCE",
  "col.total": "TOTAL",
  "col.new": "NOUVELLES",
  "col.fixed": "CORRIGÉES",
  "col.critical": "CRITIQUES",
  "col.high": "ÉLEVÉES",
  "col.medium": "MOYENNES",
  "col.low": "FAIBLES",
  "col.unknown": "INCONNUES",
  "col.database": "AVIS DU",
  "col.location": "EMPLACEMENT",
  "col.until": "JUSQU'AU",
  "col.reason": "RAISON",
  "col.open": "OUVERTES",
  "col.newThisWeek": "NOUVELLES CETTE SEMAINE",
  "col.oldest": "LA PLUS ANCIENNE DEPUIS",
  "col.lastSurvey": "DERNIER RELEVÉ",
  "col.next": "PROCHAIN",

  "watch.source.image": "image",
  "watch.source.dependencies": "paquets",
  "watch.partial": "partiel",
  "watch.excepted": "écartée",
  "watch.kind.false_positive": "faux positif",
  "watch.kind.accepted_risk": "risque accepté",
  "watch.state.active": "en vigueur",
  "watch.state.ended": "terminée avant terme",
  "watch.state.over": "échue",
  "watch.status.running": "en cours",
  "watch.status.done": "terminé",
  "watch.status.failed": "en échec",
  "watch.status.cancelled": "annulé",
  "watch.status.missed": "manqué",

  "watch.historyHeading":
    "{target} : ce qu'ont trouvé chaque analyse et chaque vérification des paquets, du plus récent au plus ancien",
  "watch.historyNone":
    "Rien n'est encore noté pour {target} : chaque analyse de son image et chaque vérification de ses paquets le sont. opsifier scan run {target}",
  "watch.historyMore": "Des résultats plus anciens sont gardés : --limit en affiche davantage, jusqu'à 400.",
  "watch.diffNone": "Rien à comparer pour {target} pour l'instant : opsifier scan run {target}",
  "watch.diffHeading": "{target}, {source} : {from} → {to}",
  "watch.diffFirst":
    "{target}, {source} : le premier résultat, du {to}. Tout ce qu'il a trouvé compte comme nouveau.",
  "watch.diffCounts": "{new} nouvelles, {fixed} corrigées, {unchanged} inchangées.",
  "watch.diffSame": "Rien n'a changé depuis le résultat précédent.",
  "watch.diffPartial":
    "Une partie de ce qu'a trouvé le résultat le plus récent n'a pas été gardée : rien de ce qui y manque n'est compté comme corrigé.",
  "watch.newHeading": "Nouvelles",
  "watch.fixedHeading": "Corrigées",
  "watch.accepted": "Écartées de {target} jusqu'au {date}, {count} en tout :",
  "watch.acceptedNote":
    "Chacune compte de nouveau après ce jour-là, et est annoncée comme nouvelle si elle est encore là.",
  "watch.exceptionsHeading": "Exceptions de {target} : {count}",
  "watch.exceptionsNone":
    "{target} n'a aucune exception. opsifier scan accept {target} <avis> --reason <pourquoi> --until <jour> en crée une.",
  "watch.ended": "Terminée : {advisory} compte de nouveau pour {target} à partir de maintenant.",

  "security.off": "La veille est arrêtée : aucun projet n'est relevé de lui-même.",
  "security.settings":
    "Chaque nuit entre {start} et {end} UTC, un projet à la fois. Alertes dès la gravité {severity}. Résultats gardés {days} jours.",
  "security.open":
    "Ouvertes : {total}. Critiques {critical}, élevées {high}, moyennes {medium}, faibles {low}, inconnues {unknown}. Nouvelles cette semaine : {week}. Écartées par une exception : {excepted}.",
  "security.oldest": "La plus ancienne encore ouverte a été trouvée le {date}.",
  "security.running": "En cours : le relevé de {project}, commencé le {date}.",
  "security.heldBack": "Les relevés attendent : {reason}",
  "security.never": "Jamais relevés : {projects}.",
  "security.noProjects": "Aucun projet pour l'instant.",
  "security.notWatched": "écarté",
  "security.ephemeral": "éphémère, à la demande",
  "security.lastSurvey": "{status}, {date}",
  "security.never.one": "jamais",
  "security.project":
    "{project} : le relevé est {status}. Ouvertes : {total}, dont critiques {critical}, élevées {high}. {new} nouvelles, {fixed} corrigées depuis le précédent.",
  "security.exceptionsHeading": "Exceptions en vigueur : {count}",
  "security.exceptionsAllHeading": "Exceptions gardées : {count}",
  "security.exceptionsNone": "Aucune exception en vigueur.",

  "usage.watchSource": "Pas une source : « {value} ». Utilisez image ou dependencies.",
  "usage.watchAccept":
    "Dites pourquoi avec --reason, et jusqu'à quand avec --until, par exemple --until 2027-03-31.",
};
