/** The texts of the same checks made on several projects. What they found is said in the contract. */
export const seriesEn = {
  "cmd.series":
    "Run the same checks on several projects and get one table: on copies that leave nothing behind, or in place",

  "flag.only": "Only these projects of the recipe, separated by commas",
  "flag.markdown": "Print what was found as Markdown, for a ticket or a message",
  "flag.csv": "Print what was found as CSV, a line for each point, for a spreadsheet",

  "col.result": "RESULT",
  "col.series": "SERIES",
  "col.asked": "ASKED FOR",
  "field.asked": "Asked for",
  "field.ended": "Ended",
  "field.ticket": "Ticket",

  "usage.tableOneWay": "--markdown and --csv are two forms of the same answer: keep one.",
  "usage.notInRecipe": "{project} is not in this recipe.",
  "usage.recipe": "{file} can't be followed as it is.",
  "confirm.seriesDelete":
    "This forgets the series {series}, its recipe and what it found. Add --yes to go ahead.",

  "empty.series": "There is none yet. Run one with: opsifier series run recipe.yml",

  "series.unknown": "There is no series with this id or this name: {series}",
  "series.state.waiting": "waiting for its turn",
  "series.state.running": "under way",
  "series.state.passed": "passed",
  "series.state.failed": "failed",
  "series.state.stopped": "stopped",
  "series.state.interrupted": "interrupted",
  "series.on.copies": "on copies",
  "series.on.services": "in place",
  "series.where": "Checked",
  "series.state": "State",
  "series.id": "Id",
  "series.line": "line {line}, {path}",
  "series.lineAlone": "line {line}",
  "series.askedBy": "Asked for by",
  "series.log": "Log",
  "series.flaws": "What does not hold:",
  "series.copyStays": "{project}: its copy stays for a day: {copy}",
  "series.asked": "{name} is under way on {count} project(s).",
  "series.look": "Where it is: opsifier series {id}",
  "series.stopHint": "Stop it: opsifier series stop {id}",
  "series.resumeHint": "Go on with what is left: opsifier series resume {id}",
  "series.following": "{name} is under way. Stopping here leaves it going on: opsifier series stop {id}",
  "series.detached": "Stopped waiting for {action}. It goes on at the panel.",
  "series.gaveUp": "The panel has been out of reach for too long. {action} may still go on there.",
  "series.stopping": "{name} is being stopped. What it found is kept.",
  "series.deleted": "{name} is forgotten.",
  "series.notPassed": "{name} did not pass. {summary}",
} as const;

export const seriesFr: Record<keyof typeof seriesEn, string> = {
  "cmd.series":
    "Faire les mêmes essais sur plusieurs projets et recevoir un seul tableau : sur des copies qui ne laissent rien, ou sur place",

  "flag.only": "Seulement ces projets de la recette, séparés par des virgules",
  "flag.markdown": "Écrire les résultats en Markdown, pour un ticket ou un message",
  "flag.csv": "Écrire les résultats en CSV, une ligne par point, pour un tableur",

  "col.result": "RÉSULTAT",
  "col.series": "SÉRIE",
  "col.asked": "DEMANDÉE",
  "field.asked": "Demandée",
  "field.ended": "Finie",
  "field.ticket": "Ticket",

  "usage.tableOneWay": "--markdown et --csv sont deux formes de la même réponse : gardez-en une.",
  "usage.notInRecipe": "{project} n'est pas dans cette recette.",
  "usage.recipe": "{file} ne peut pas être suivi tel quel.",
  "confirm.seriesDelete":
    "Ceci oublie la série {series}, sa recette et ce qu'elle a trouvé. Ajoutez --yes pour continuer.",

  "empty.series": "Aucune pour l'instant. Lancez-en une avec : opsifier series run recipe.yml",

  "series.unknown": "Aucune série n'a cet identifiant ni ce nom : {series}",
  "series.state.waiting": "attend son tour",
  "series.state.running": "en cours",
  "series.state.passed": "réussie",
  "series.state.failed": "échouée",
  "series.state.stopped": "arrêtée",
  "series.state.interrupted": "interrompue",
  "series.on.copies": "sur des copies",
  "series.on.services": "sur place",
  "series.where": "Essais",
  "series.state": "État",
  "series.id": "Identifiant",
  "series.line": "ligne {line}, {path}",
  "series.lineAlone": "ligne {line}",
  "series.askedBy": "Demandée par",
  "series.log": "Journal",
  "series.flaws": "Ce qui ne tient pas :",
  "series.copyStays": "{project} : sa copie reste un jour : {copy}",
  "series.asked": "{name} est en cours sur {count} projet(s).",
  "series.look": "Où elle en est : opsifier series {id}",
  "series.stopHint": "L'arrêter : opsifier series stop {id}",
  "series.resumeHint": "Reprendre ce qui reste : opsifier series resume {id}",
  "series.following": "{name} est en cours. S'arrêter ici ne l'interrompt pas : opsifier series stop {id}",
  "series.detached": "Fin de l'attente de {action}. La série continue sur le panneau.",
  "series.gaveUp":
    "Le panneau est hors d'atteinte depuis trop longtemps. {action} continue peut-être là-bas.",
  "series.stopping": "{name} s'arrête. Ce qu'elle a trouvé est gardé.",
  "series.deleted": "{name} est oubliée.",
  "series.notPassed": "{name} n'a pas réussi. {summary}",
};
