/** The texts of a deployment that proves itself. `messages.ts` puts them with the others. */
export const checkedEn = {
  "flag.check":
    "Open the site's pages before and after, and go back by itself, databases included, if one got worse",
  "flag.tag":
    "With --check, deploy this other tag of the same image. It is saved only if the deployment is kept",
  "flag.detachCheck": "With --check, start it and return at once",
  "flag.checked": "Only those that were checked, and what became of them",
  "flag.withDatabases": "Go back to before the last checked deployment, its databases included",

  "usage.withCheck": "{flag} goes with --check.",
  "usage.withDatabasesVersion":
    "--with-databases goes back to before the last checked deployment: it takes no version.",

  "col.change": "WHAT GOT WORSE",
  "col.worsePages": "PAGES WORSE",

  "checked.queued": "{target}: checked deployment queued as action {action} ({status}).",
  "checked.none": "No deployment of {target} was checked yet: opsifier deploy {target} --check",
  "checked.heading": "{target}: checked deployment of {date}, {status} after {duration}",
  "checked.version": "Version {number}, from version {from}: {image}",
  "checked.status.running": "in progress",
  "checked.status.kept": "kept",
  "checked.status.reverted": "went back",
  "checked.status.failed": "nothing changed",
  "checked.status.stuck": "needs a person",
  "checked.status.interrupted": "cut short",
  "checked.reason.no-page-before":
    "No page of the site was there before the deployment, so there was nothing to compare with.",
  "checked.reason.backup-failed": "A database could not be copied.",
  "checked.reason.deploy-failed": "The new version could not be put in place.",
  "checked.reason.script-failed": "A script that follows the deployments failed.",
  "checked.reason.pages-unreadable": "The pages could not be opened again after the deployment.",
  "checked.reason.worse": "Pages that got worse: {worse} of {total}.",
  "checked.reason.cancelled": "Somebody cancelled it.",
  "checked.reason.asked": "Somebody asked to undo it.",
  "checked.outcome.running": "It has not ended yet.",
  "checked.outcome.kept": "Pages looked at before and after: {total}. None got worse.",
  "checked.outcome.reverted": "Version {number} runs again.",
  "checked.outcome.revertedWithData": "Version {number} runs again, with its databases as they were.",
  "checked.outcome.failed": "The service runs as before.",
  "checked.outcome.stuck": "It could not be undone to the end. Look at the service.",
  "checked.outcome.interrupted": "It was cut short, so nobody checked what runs now. Look at the site.",
  "checked.outcome.halfWay":
    "The panel stopped while it went back, so its version and its databases may not go together. Undo it again to finish.",
  "checked.page.held": "holds",
  "checked.page.worse": "worse",
  "checked.page.unseen": "not seen again",
  "checked.worse.broken": "An error where there was none",
  "checked.worse.new-error": "Another error than before",
  "checked.worse.moved": "Its address now leads to {url}",
  "checked.worse.emptied": "More than half of its text is gone: {before} words before, {after} now",
  "checked.worse.failing-requests": "What it asks its own site for now fails",
  "checked.databases": "Databases: {list}",
  "checked.database.copied": "{name} (copied)",
  "checked.database.restored": "{name} (put back as it was)",
  "checked.database.no-copies": "{name} (left alone: its engine has no copies)",
  "checked.database.not-running": "{name} (left alone: it was not running)",
  "checked.scripts": "Scripts: {list}",
  "checked.script.succeeded": "succeeded",
  "checked.script.failed": "failed",
  "checked.script.timed_out": "took too long",
  "checked.script.cancelled": "cancelled",
  "checked.script.skipped": "did not start",
  "checked.script.other": "ended without an answer",
  "checked.script.undo": "after the way back",
  "checked.still": "Still not as before, now that the earlier version is back: {pages}",
  "checked.shown":
    "Still showing what the version that left showed: {pages}. Something outside the databases may be keeping it, such as a cache in Redis: clear it, and add a script that does after each deployment.",
  "checked.lacksScript":
    'No script followed it. If a new version has to update its database or clear its caches first, add one: opsifier scripts add {target} <name> --command "<script>" --after-deploy',
  "checked.nextUndo": "Undo it, databases included: opsifier rollback {target} --with-databases",
  "checked.notKept": "The new version of {target} did not stay: {reason}",
  "checked.notChecked": "The new version of {target} stays, but nobody knows whether it holds: {reason}",
  "checked.notDeployed": "Nothing was deployed on {target}: {reason}",
  "checked.notUndone": "The deployment of {target} could not be undone: {reason}",
  "checked.confirmUndo":
    "{target} goes back to before its last checked deployment: version {number} runs again. {databases} Run it again with --confirm {name}.",
  "checked.confirmDatabases":
    "Put back as they were right before it: {names}. What people wrote in them since then is no longer there afterwards, and a safety backup of it is taken first.",
  "checked.confirmShared": "What works with the same databases stops meanwhile, then starts again: {names}.",
  "checked.confirmNoDatabase": "No database goes back.",
  "checked.cannotUndo":
    "No checked deployment of {target} can be undone: none was kept, something else was deployed since, or its copies are gone. opsifier rollback {target} goes back to an earlier version, databases left as they are.",
  "checked.undoQueued":
    "{target}: going back to v{version}, databases included, as action {action} ({status}).",
  "checked.undoneBefore":
    "{target}: this was asked for before, as action {action} ({status}). Nothing more was started.",
} as const;

export const checkedFr: Record<keyof typeof checkedEn, string> = {
  "flag.check":
    "Ouvrir les pages du site avant et après, et revenir en arrière tout seul, bases comprises, si l'une est moins bonne",
  "flag.tag":
    "Avec --check, déployer cet autre tag de la même image. Il n'est enregistré que si le déploiement est gardé",
  "flag.detachCheck": "Avec --check, le lancer et rendre la main aussitôt",
  "flag.checked": "Seulement ceux qui ont été vérifiés, et ce qu'ils sont devenus",
  "flag.withDatabases": "Revenir avant le dernier déploiement vérifié, bases comprises",

  "usage.withCheck": "{flag} va avec --check.",
  "usage.withDatabasesVersion":
    "--with-databases revient avant le dernier déploiement vérifié : il ne prend pas de version.",

  "col.change": "CE QUI EST MOINS BON",
  "col.worsePages": "PAGES MOINS BONNES",

  "checked.queued": "{target} : déploiement vérifié en file, action {action} ({status}).",
  "checked.none": "Aucun déploiement de {target} n'a encore été vérifié : opsifier deploy {target} --check",
  "checked.heading": "{target} : déploiement vérifié du {date}, {status} après {duration}",
  "checked.version": "Version {number}, depuis la version {from} : {image}",
  "checked.status.running": "en cours",
  "checked.status.kept": "gardé",
  "checked.status.reverted": "revenu en arrière",
  "checked.status.failed": "rien n'a changé",
  "checked.status.stuck": "demande quelqu'un",
  "checked.status.interrupted": "coupé en route",
  "checked.reason.no-page-before":
    "Aucune page du site ne s'ouvrait avant le déploiement : il n'y avait rien à quoi comparer.",
  "checked.reason.backup-failed": "Une base n'a pas pu être copiée.",
  "checked.reason.deploy-failed": "La nouvelle version n'a pas pu être mise en place.",
  "checked.reason.script-failed": "Un script qui suit les déploiements a échoué.",
  "checked.reason.pages-unreadable": "Les pages n'ont pas pu être rouvertes après le déploiement.",
  "checked.reason.worse": "Pages moins bonnes qu'avant : {worse} sur {total}.",
  "checked.reason.cancelled": "Quelqu'un l'a annulé.",
  "checked.reason.asked": "Quelqu'un a demandé de revenir en arrière.",
  "checked.outcome.running": "Il n'est pas encore terminé.",
  "checked.outcome.kept": "Pages regardées avant et après : {total}. Aucune n'est moins bonne.",
  "checked.outcome.reverted": "La version {number} tourne à nouveau.",
  "checked.outcome.revertedWithData":
    "La version {number} tourne à nouveau, avec ses bases comme elles étaient.",
  "checked.outcome.failed": "Le service tourne comme avant.",
  "checked.outcome.stuck": "Le retour en arrière n'est pas allé au bout. Regardez le service.",
  "checked.outcome.interrupted":
    "Il s'est arrêté avant la fin, personne n'a donc vérifié ce qui tourne. Regardez le site.",
  "checked.outcome.halfWay":
    "Le panneau s'est arrêté pendant le retour en arrière : sa version et ses bases ne vont peut-être pas ensemble. Relancez le retour pour le finir.",
  "checked.page.held": "tient",
  "checked.page.worse": "moins bonne",
  "checked.page.unseen": "pas revue",
  "checked.worse.broken": "Une erreur là où il n'y en avait pas",
  "checked.worse.new-error": "Une autre erreur qu'avant",
  "checked.worse.moved": "Son adresse mène maintenant à {url}",
  "checked.worse.emptied":
    "Plus de la moitié de son texte a disparu : {before} mots avant, {after} maintenant",
  "checked.worse.failing-requests": "Ce qu'elle demande à son propre site échoue maintenant",
  "checked.databases": "Bases : {list}",
  "checked.database.copied": "{name} (copiée)",
  "checked.database.restored": "{name} (remise comme elle était)",
  "checked.database.no-copies": "{name} (laissée telle quelle : son moteur n'a pas de copies)",
  "checked.database.not-running": "{name} (laissée telle quelle : elle ne tournait pas)",
  "checked.scripts": "Scripts : {list}",
  "checked.script.succeeded": "réussi",
  "checked.script.failed": "échoué",
  "checked.script.timed_out": "trop long",
  "checked.script.cancelled": "annulé",
  "checked.script.skipped": "pas démarré",
  "checked.script.other": "terminé sans réponse",
  "checked.script.undo": "après le retour en arrière",
  "checked.still": "Toujours pas comme avant, la version d'avant étant revenue : {pages}",
  "checked.shown":
    "Montre encore ce que montrait la version retirée : {pages}. Un cache, dans Redis par exemple, le garde peut-être en dehors des bases : videz-le, et ajoutez un script qui le fait après chaque déploiement.",
  "checked.lacksScript":
    "Aucun script ne l'a suivi. Si une nouvelle version doit d'abord mettre sa base à jour ou vider ses caches, ajoutez-en un : opsifier scripts add {target} <nom> --command \"<script>\" --after-deploy",
  "checked.nextUndo": "Revenir en arrière, bases comprises : opsifier rollback {target} --with-databases",
  "checked.notKept": "La nouvelle version de {target} n'est pas restée : {reason}",
  "checked.notChecked":
    "La nouvelle version de {target} reste, mais personne ne sait si elle tient : {reason}",
  "checked.notDeployed": "Rien n'a été déployé sur {target} : {reason}",
  "checked.notUndone": "Le retour en arrière de {target} n'est pas allé au bout : {reason}",
  "checked.confirmUndo":
    "{target} revient avant son dernier déploiement vérifié : la version {number} tourne à nouveau. {databases} Relancez avec --confirm {name}.",
  "checked.confirmDatabases":
    "Remises comme elles étaient juste avant : {names}. Ce que l'on y a écrit depuis n'y sera plus ensuite, et une copie de sécurité en est prise d'abord.",
  "checked.confirmShared":
    "Ce qui travaille avec les mêmes bases s'arrête pendant ce temps, puis redémarre : {names}.",
  "checked.confirmNoDatabase": "Aucune base ne revient en arrière.",
  "checked.cannotUndo":
    "On ne peut revenir avant aucun déploiement vérifié de {target} : aucun n'a été gardé, autre chose a été déployé depuis, ou ses copies ne sont plus là. opsifier rollback {target} revient à une version précédente, sans toucher aux bases.",
  "checked.undoQueued":
    "{target} : retour à v{version} en file, bases comprises, action {action} ({status}).",
  "checked.undoneBefore":
    "{target} : déjà demandé, c'est l'action {action} ({status}). Rien de plus n'a été lancé.",
};
