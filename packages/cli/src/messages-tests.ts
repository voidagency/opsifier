/** The texts of `opsifier tests`. `messages.ts` puts them with the others. */
export const testsEn = {
  "cmd.tests":
    "Show what a service's last tests found, look at its site in a real browser, or run the project's Playwright tests",

  "flag.testsPath":
    "A page, from the site's root, such as /contact. Repeat it, or separate pages with commas. With set, the pages every check opens",
  "flag.testsAccept":
    "The words on the button that accepts cookies, or #its-name, when it is not found without it",
  "flag.testsRefuse": "The words on the button that refuses them, or #its-name",
  "flag.testsAllow":
    "What may run before a choice: a tool, a site or a cookie, by its name. Repeat it for several. “Google consent mode” allows Google's tools as long as they say that nobody agreed",
  "flag.testsPage": "A page that only somebody signed in can open",
  "flag.testsUser": "The account to sign in with: one made for tests",
  "flag.testsPasswordFrom":
    "The variable of this machine that holds its password. It is used for this run, and never kept",
  "flag.testsSecretFrom":
    "The variable that holds the key an authenticator app was given for it. Without it, no code is typed",
  "flag.testsShows": "Words that the page only shows to somebody signed in",
  "flag.testsRefusal":
    "What the site says to an account that has no second step yet, when it has to refuse it",
  "flag.testsField":
    "How a style sheet would name a field that is not found without it: user, password, code or submit",
  "flag.testsPolicy": "A content policy to try in place of the site's own. Nothing changes on the site",
  "flag.testsPolicyFile": "The same, from a file of this machine",
  "flag.testsEnforce": "Hold this browser to the policy that the site only reports on",
  "flag.testsNoAccept":
    "Leave the cookies unaccepted. They are accepted otherwise, so that all of the site is there",
  "flag.testsFolder":
    "The folder with the Playwright configuration, in the box's workspace, or in what --from sends",
  "flag.testsFrom":
    "Send this folder of this machine and run the tests in it. Installed packages and earlier reports are left out",
  "flag.testsGrep": "Only the tests whose title matches this expression",
  "flag.testsProject": "Only this project of the Playwright configuration. Repeat it for several",
  "flag.testsFile": "Only this test file, or those whose path matches this expression. Repeat it for several",
  "flag.testsPublic": "Open the site through its domain, as a visitor, instead of beside its container",
  "flag.testsTrace": "Keep a trace of each test that fails in the report: the page, step by step",
  "flag.testsEnv":
    "A variable for the tests, as NAME=value, or NAME alone for the value it has here. It is not kept",
  "flag.testsPlaywright":
    "Run what --from sends with this version of Playwright, such as 1.65.1, instead of the panel's own",
  "flag.testsAfterDeploy": "Check the pages after each deployment that succeeds",
  "flag.testsNoAfterDeploy": "Stop checking them after deployments",
  "flag.testsRun": "A run other than the last one, by its id: opsifier tests history lists them",
  "flag.testsOutput": "Where the report goes, or the folder of the pictures. Here when not given",

  "col.page": "PAGE",
  "col.problem": "WHAT IS WRONG",
  "col.point": "POINT",
  "col.seen": "WHAT WAS SEEN",
  "col.tested": "TESTED",
  "col.result": "RESULT",
  "col.duration": "DURATION",
  "col.run": "RUN",
  "col.folder": "FOLDER",

  "tests.none":
    "{target} has no test run yet: opsifier tests pages {target} opens its pages in a real browser.",
  "tests.not_deployed": "{target} is not deployed yet, so there is nothing to test: opsifier deploy {target}",
  "tests.no_domain":
    "{target} has no domain, so no page to open: opsifier domains add {target} <host> gives it one.",
  "tests.locked":
    "{target} is locked, like every site of this server: nobody has a password for them yet. An administrator gives one in the panel's settings, under Purpose.",
  "tests.queued": "{target}: tests queued as action {action} ({status}). The run will have that id.",
  "tests.interrupted": "Interrupted: the tests were sent, and not started.",
  "tests.pagesHeading": "{target}: pages of {address}, checked on {date} in {duration}",
  "tests.suiteHeading":
    "{target}: tests ({place}) on {address}, run on {date} in {duration} with Playwright {playwright}",
  "tests.readyHeading": "{target}: {check} on {address}, checked on {date} in {duration}",
  "tests.sentRoot": "sent folder",
  "tests.sentFolder": "{folder} in the sent folder",
  "tests.pageCounts": "Pages with errors: {failed} of {total}. Warnings: {warnings}.",
  "tests.pointCounts":
    "Points that hold: {passed} of {total}. Worth a look: {warned}. Don't hold: {failed}. Could not be seen: {undone}. Don't apply: {skipped}.",
  "tests.moreSeen": "and {count} more",
  "tests.readyFailed":
    "{check}: some points of {target} don't hold ({failed}), or could not be seen ({undone}).",
  "tests.readyStopped": "{check}: the check of {target} stopped before its end.",
  "tests.counts": "{failed} failed, {flaky} unstable, {passed} passed, {skipped} skipped",
  "tests.stoppedOutside": "The tests stopped on an error outside any of them.",
  "tests.pagesFailed": "Some pages of {target} have errors: {failed} of {total}.",
  "tests.suiteFailed": "The tests of {target} did not pass: {result}",
  "tests.errorsOutside": "Outside the tests:",
  "tests.checkStopped": "What stopped the check before its end:",
  "tests.pagesStopped": "The check of the pages of {target} stopped before its end.",
  "tests.omitted": "Tests counted and not described: {count}.",
  "tests.pages": "pages",
  "tests.warnings": "warnings: {count}",
  "tests.tries": "passed on try {count}",
  "tests.times": "{count} times",
  "tests.only.desktop": "on a computer only",
  "tests.only.phone": "on a phone only",
  "tests.state.failed": "failed",
  "tests.state.flaky": "unstable",
  "tests.state.warning": "warning",
  "tests.state.passed": "passed",
  "tests.state.skipped": "-",
  "tests.state.unseen": "unseen",
  "tests.problem.unreachable": "The page did not open",
  "tests.problem.timeout": "No answer within {detail} seconds",
  "tests.problem.crashed": "The page made the browser's tab crash",
  "tests.problem.http-status": "The page answers with error {status}",
  "tests.problem.blank": "The page is blank: no text and no picture",
  "tests.problem.download": "This address sends a file, not a page",
  "tests.problem.script-error": "A script stopped on an error",
  "tests.problem.request-status": "A file the page needs answers with error {status}",
  "tests.problem.request-failed": "A file the page needs did not come",
  "tests.problem.broken-image": "A picture does not show",
  "tests.problem.console-error": "The page reports an error in the browser's console",
  "tests.problem.slow-load": "Still loading after {detail} seconds",
  "tests.problem.wide-page": "Wider than the screen by {detail} pixels",
  "tests.problem.left-site": "This address leads to another site",
  "tests.note.certificate":
    "A browser does not trust this site's certificate: {detail}. The pages were opened all the same.",
  "tests.note.out-of-time": "Time ran out before the end. What is shown was tested, the rest was not.",
  "tests.note.browser-missing":
    "Left out, since it asks for a browser the panel does not have: {detail}. Tests run in Chromium.",
  "tests.note.password-unknown":
    "This site asks for a password, and the panel keeps no copy of it. Set it again in its Security tab so that tests can get in.",
  "tests.note.report-too-large": "The report was too large to keep. The results are complete.",
  "tests.checked": "Pages a check opens: {paths}.",
  "tests.afterDeploy": "They are checked after each deployment.",
  "tests.notAfterDeploy": "They are not checked after deployments.",
  "tests.suiteFolder": "Tests run from {folder} when no folder is named.",
  "tests.noSuites":
    "No Playwright configuration in this workspace. opsifier tests run {target} --from ./tests sends the tests of a folder of this machine.",
  "tests.links": "Linked from the first page, and not checked: {paths}",
  "tests.nextPictures": "Save its pictures: opsifier tests pictures {target}",
  "tests.nextReport": "Playwright's report, {size}: opsifier tests report {target}",
  "tests.nextHistory": "{count} runs are kept: opsifier tests history {target}",
  "tests.noPictures": "The last run of {target}, or the one named here, has no picture.",
  "tests.noReport":
    "{target} has no report to give: only the project's own tests leave one, and the oldest reports go first.",
  "tests.picturesSaved": "Pictures saved in {folder}:",
  "tests.reportSaved":
    "Report saved as {file} ({size}). Unpack it, then open report/html/index.html, or run npx playwright show-report report/html to see traces too.",
  "tests.alreadyThere": "{file} is already there. Give another place with --output.",
  "tests.notSaved": "Could not write {file}: {reason}",

  "usage.testsEnv": "{name} has no value here. Write it as {name}=value, or set it first.",
  "usage.testsNeeds": "{flag} is needed here, once: opsifier tests --help shows how.",
  "usage.testsSecret":
    "{name} has no value here. Set it first: what a password is never goes in the command itself.",
  "usage.testsField": "Write a field as name=selector, such as code=#otp. Names: {names}.",
  "usage.testsPolicyTwice": "Give --policy or --policy-file, not both.",
  "usage.testsPolicyFile": "Could not read {file}: {reason}",
  "usage.testsSecretsAlone": "--include-secrets goes with --from.",
  "usage.testsBothWays": "Give --after-deploy or --no-after-deploy, not both.",
  "usage.testsNothing": "Say what changes: --path, --after-deploy, --no-after-deploy or --folder.",
} as const;

export const testsFr: Record<keyof typeof testsEn, string> = {
  "cmd.tests":
    "Afficher ce que les derniers tests d'un service ont trouvé, regarder son site dans un vrai navigateur, ou lancer les tests Playwright du projet",

  "flag.testsPath":
    "Une page, depuis la racine du site, comme /contact. À répéter, ou plusieurs séparées par des virgules. Avec set, les pages ouvertes à chaque vérification",
  "flag.testsAccept":
    "Les mots du bouton qui accepte les cookies, ou #son-nom, s'il n'est pas trouvé sans cela",
  "flag.testsRefuse": "Les mots du bouton qui les refuse, ou #son-nom",
  "flag.testsAllow":
    "Ce qui peut démarrer avant tout choix : un outil, un site ou un cookie, par son nom. À répéter pour plusieurs. « Google consent mode » permet les outils de Google tant qu'ils disent que personne n'a accepté",
  "flag.testsPage": "Une page réservée aux personnes connectées",
  "flag.testsUser": "Le compte à employer : un compte fait pour les essais",
  "flag.testsPasswordFrom":
    "La variable de cette machine qui contient son mot de passe. Il sert pour cet essai, et n'est jamais conservé",
  "flag.testsSecretFrom":
    "La variable qui contient la clé donnée à une application d'authentification. Sans elle, aucun code n'est tapé",
  "flag.testsShows": "Des mots que la page ne montre qu'à une personne connectée",
  "flag.testsRefusal":
    "Ce que le site dit à un compte qui n'a pas encore de seconde étape, quand il doit le refuser",
  "flag.testsField":
    "Comment une feuille de style nommerait un champ qui n'est pas trouvé sans cela : user, password, code ou submit",
  "flag.testsPolicy":
    "Une politique de contenu à essayer à la place de celle du site. Rien ne change sur le site",
  "flag.testsPolicyFile": "La même chose, depuis un fichier de cette machine",
  "flag.testsEnforce": "Appliquer dans ce navigateur la politique que le site ne fait qu'observer",
  "flag.testsNoAccept":
    "Ne pas accepter les cookies. Ils le sont sinon, pour que tout ce que le site emploie soit là",
  "flag.testsFolder":
    "Le dossier qui contient la configuration de Playwright, dans l'espace de travail de la box, ou dans ce que --from envoie",
  "flag.testsFrom":
    "Envoyer ce dossier de cette machine et lancer ses tests. Les paquets installés et les anciens rapports sont laissés de côté",
  "flag.testsGrep": "Seulement les tests dont le titre correspond à cette expression",
  "flag.testsProject": "Seulement ce projet de la configuration Playwright. À répéter pour plusieurs",
  "flag.testsFile":
    "Seulement ce fichier de test, ou ceux dont le chemin correspond à cette expression. À répéter pour plusieurs",
  "flag.testsPublic": "Ouvrir le site par son domaine, comme un visiteur, plutôt qu'à côté de son conteneur",
  "flag.testsTrace": "Garder dans le rapport une trace de chaque test qui échoue : la page, étape par étape",
  "flag.testsEnv":
    "Une variable pour les tests, écrite NOM=valeur, ou NOM seul pour la valeur qu'elle a ici. Elle n'est pas conservée",
  "flag.testsPlaywright":
    "Lancer ce que --from envoie avec cette version de Playwright, comme 1.65.1, plutôt que celle du panneau",
  "flag.testsAfterDeploy": "Vérifier les pages après chaque déploiement réussi",
  "flag.testsNoAfterDeploy": "Ne plus les vérifier après les déploiements",
  "flag.testsRun": "Un autre essai que le dernier, par son identifiant : opsifier tests history les liste",
  "flag.testsOutput": "Où enregistrer le rapport, ou le dossier des images. Ici sans cette option",

  "col.page": "PAGE",
  "col.problem": "CE QUI NE VA PAS",
  "col.point": "POINT",
  "col.seen": "CE QUI A ÉTÉ VU",
  "col.tested": "TESTÉ",
  "col.result": "RÉSULTAT",
  "col.duration": "DURÉE",
  "col.run": "ESSAI",
  "col.folder": "DOSSIER",

  "tests.none":
    "{target} n'a pas encore été testé : opsifier tests pages {target} ouvre ses pages dans un vrai navigateur.",
  "tests.not_deployed":
    "{target} n'est pas encore déployé : il n'y a rien à tester. Pour le déployer : opsifier deploy {target}",
  "tests.no_domain":
    "{target} n'a pas de domaine, donc pas de page à ouvrir. Pour lui en donner un : opsifier domains add {target} <hôte>",
  "tests.locked":
    "{target} est verrouillé, comme tous les sites de ce serveur : personne n'a encore de mot de passe. Un administrateur en donne un dans les réglages du panneau, à la page Rôle.",
  "tests.queued":
    "{target} : tests en file d'attente, action {action} ({status}). L'essai aura le même identifiant.",
  "tests.interrupted": "Interrompu : les tests ont été envoyés, mais pas lancés.",
  "tests.pagesHeading": "{target} : pages de {address}, vérifiées le {date} en {duration}",
  "tests.suiteHeading":
    "{target} : tests ({place}) sur {address}, lancés le {date}, terminés en {duration}, avec Playwright {playwright}",
  "tests.readyHeading": "{target} : {check} sur {address}, vérifié le {date} en {duration}",
  "tests.sentRoot": "dossier envoyé",
  "tests.sentFolder": "{folder} dans le dossier envoyé",
  "tests.pageCounts": "Pages avec des erreurs : {failed} sur {total}. Avertissements : {warnings}.",
  "tests.pointCounts":
    "Points bons : {passed} sur {total}. À regarder : {warned}. Mauvais : {failed}. Pas pu être vus : {undone}. Sans objet : {skipped}.",
  "tests.moreSeen": "et {count} de plus",
  "tests.readyFailed":
    "{check} : des points de {target} sont mauvais ({failed}), ou n'ont pas pu être vus ({undone}).",
  "tests.readyStopped": "{check} : la vérification de {target} s'est arrêtée avant la fin.",
  "tests.counts": "échoués : {failed}, instables : {flaky}, réussis : {passed}, ignorés : {skipped}",
  "tests.stoppedOutside": "Les tests se sont arrêtés sur une erreur en dehors d'eux.",
  "tests.pagesFailed": "Des pages de {target} ont des erreurs : {failed} sur {total}.",
  "tests.suiteFailed": "Les tests de {target} ne sont pas passés : {result}",
  "tests.errorsOutside": "En dehors des tests :",
  "tests.checkStopped": "Ce qui a arrêté la vérification avant la fin :",
  "tests.pagesStopped": "La vérification des pages de {target} s'est arrêtée avant la fin.",
  "tests.omitted": "Tests comptés mais non décrits : {count}.",
  "tests.pages": "pages",
  "tests.warnings": "avertissements : {count}",
  "tests.tries": "réussi à l'essai {count}",
  "tests.times": "{count} fois",
  "tests.only.desktop": "sur ordinateur seulement",
  "tests.only.phone": "sur téléphone seulement",
  "tests.state.failed": "échoué",
  "tests.state.flaky": "instable",
  "tests.state.warning": "à regarder",
  "tests.state.passed": "réussi",
  "tests.state.skipped": "-",
  "tests.state.unseen": "pas vu",
  "tests.problem.unreachable": "La page ne s'est pas ouverte",
  "tests.problem.timeout": "Pas de réponse en {detail} secondes",
  "tests.problem.crashed": "La page a fait planter l'onglet du navigateur",
  "tests.problem.http-status": "La page répond avec l'erreur {status}",
  "tests.problem.blank": "La page est vide : ni texte ni image",
  "tests.problem.download": "Cette adresse envoie un fichier, pas une page",
  "tests.problem.script-error": "Un script s'est arrêté sur une erreur",
  "tests.problem.request-status": "Un fichier utile à la page répond avec l'erreur {status}",
  "tests.problem.request-failed": "Un fichier utile à la page n'est pas arrivé",
  "tests.problem.broken-image": "Une image ne s'affiche pas",
  "tests.problem.console-error": "La page signale une erreur dans la console du navigateur",
  "tests.problem.slow-load": "Toujours en chargement après {detail} secondes",
  "tests.problem.wide-page": "Plus large que l'écran de {detail} pixels",
  "tests.problem.left-site": "Cette adresse mène à un autre site",
  "tests.note.certificate":
    "Un navigateur ne fait pas confiance au certificat de ce site : {detail}. Les pages ont été ouvertes quand même.",
  "tests.note.out-of-time": "Le temps a manqué avant la fin. Ce qui est affiché a été testé, le reste non.",
  "tests.note.browser-missing":
    "Laissé de côté, car il demande un navigateur que le panneau n'a pas : {detail}. Les tests tournent dans Chromium.",
  "tests.note.password-unknown":
    "Ce site demande un mot de passe dont le panneau n'a pas de copie. Redéfinissez-le dans son onglet Sécurité pour que les tests puissent entrer.",
  "tests.note.report-too-large":
    "Le rapport était trop gros pour être conservé. Les résultats sont complets.",
  "tests.checked": "Pages ouvertes à chaque vérification : {paths}.",
  "tests.afterDeploy": "Elles sont vérifiées après chaque déploiement.",
  "tests.notAfterDeploy": "Elles ne sont pas vérifiées après les déploiements.",
  "tests.suiteFolder": "Les tests sont lancés depuis {folder} quand aucun dossier n'est précisé.",
  "tests.noSuites":
    "Aucune configuration Playwright dans cet espace de travail. opsifier tests run {target} --from ./tests envoie les tests d'un dossier de cette machine.",
  "tests.links": "Liées depuis la première page, et non vérifiées : {paths}",
  "tests.nextPictures": "Pour enregistrer ses images : opsifier tests pictures {target}",
  "tests.nextReport": "Le rapport de Playwright, {size} : opsifier tests report {target}",
  "tests.nextHistory": "{count} essais sont conservés : opsifier tests history {target}",
  "tests.noPictures": "Le dernier essai de {target}, ou celui nommé ici, n'a pas d'image.",
  "tests.noReport":
    "{target} n'a pas de rapport à donner : seuls les tests du projet en laissent un, et les plus anciens partent en premier.",
  "tests.picturesSaved": "Images enregistrées dans {folder} :",
  "tests.reportSaved":
    "Rapport enregistré dans {file} ({size}). Décompressez-le, puis ouvrez report/html/index.html, ou lancez npx playwright show-report report/html pour voir aussi les traces.",
  "tests.alreadyThere": "{file} existe déjà. Donnez un autre emplacement avec --output.",
  "tests.notSaved": "Impossible d'écrire {file} : {reason}",

  "usage.testsEnv": "{name} n'a pas de valeur ici. Écrivez {name}=valeur, ou définissez-la d'abord.",
  "usage.testsNeeds": "{flag} est nécessaire ici, une fois : opsifier tests --help montre comment.",
  "usage.testsSecret":
    "{name} n'a pas de valeur ici. Donnez-lui-en une d'abord : un mot de passe ne s'écrit jamais dans la commande.",
  "usage.testsField": "Écrivez un champ sous la forme nom=sélecteur, comme code=#otp. Noms : {names}.",
  "usage.testsPolicyTwice": "Donnez --policy ou --policy-file, pas les deux.",
  "usage.testsPolicyFile": "Impossible de lire {file} : {reason}",
  "usage.testsSecretsAlone": "--include-secrets va avec --from.",
  "usage.testsBothWays": "Donnez --after-deploy ou --no-after-deploy, pas les deux.",
  "usage.testsNothing": "Dites ce qui change : --path, --after-deploy, --no-after-deploy ou --folder.",
};
