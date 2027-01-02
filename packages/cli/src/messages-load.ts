/** The texts of `opsifier tests load`. `messages.ts` puts them with the others. */
export const loadEn = {
  "flag.loadVisitors": "How many visitors ask for pages at once, each as soon as it has the one before",
  "flag.loadSeconds": "For how long they do, with each number of copies",
  "flag.loadCopies":
    "How many copies of the service run, one measure after the other: 1,2 without this flag, and 1,2,2,1 to go back and forth",
  "flag.loadUncached": "Give each request an address of its own, so that no cache has its answer",
  "flag.loadNoStop": "Leave every copy running, without seeing what visitors get when one ends at once",
  "flag.loadConfirm": "The service's name: its copies end, and its server works hard meanwhile",

  "confirm.load":
    "{target} is about to run as {copies} in turn, with {visitors} visitors for {seconds} seconds each time.",
  "confirm.loadStop": "A copy then ends at once, as in a crash: with one copy alone, the site goes away.",
  "confirm.loadHow":
    "As many copies run afterwards as now. Never do this to a site people depend on. Add --confirm {service} to go on.",

  "usage.loadCopies": "--copies takes numbers between commas, such as 1,2. It was: {value}",

  "col.copies": "COPIES",
  "col.perSecond": "PAGES/S",
  "col.half": "HALF IN",
  "col.most": "95 % IN",
  "col.nearlyAll": "99 % IN",
  "col.failed": "FAILED",
  "col.memory": "MEMORY",
  "col.cores": "CORES",
  "col.away": "NO PAGE FOR",
  "col.back": "BACK IN",
  "col.measured": "MEASURED",
  "col.asked": "ASKED",

  "load.queued": "{target}: measure queued as action {action} ({status}). It will have that id.",
  "load.headline": "{target} under load, {time}: {visitors} visitors for {seconds} seconds each time.",
  "load.uncached": "Each request had an address of its own, which no cache had seen.",
  "load.simulated": "This panel runs without Docker: these figures are made up.",
  "load.failed": "This measure did not go to its end: opsifier action {id} says why.",
  "load.running": "This measure goes on: these are its figures so far.",
  "load.nothing": "It has no figure to give.",
  "load.stops": "When a copy ends at once, as four visitors see it:",
  "load.never": "never",
  "load.notBack": "not in time",
  "load.pages": "Page by page, 95 % in:",
  "load.failures": "With {copies}, in place of a page: {failures}.",
  "load.failure": "{what} ({count})",
  "load.timeout": "no answer",
  "load.cut": "connection cut",
  "load.ended": "With {copies}, {ended} ended under load: {reason}.",
  "load.copy": "1 copy",
  "load.copies": "{count} copies",
  "load.reason.memory_limit": "it used all the memory it may",
  "load.reason.server_memory": "the server had no memory left",
  "load.reason.unhealthy": "its health check failed too often",
  "load.reason.other": "opsifier logs {target} may say why",
  "load.note.emulated":
    "This service isn't made for the processor of its server, which has to imitate another: it is faster on one it is made for.",
  "load.note.server-full":
    "The server had no processor left to give: more copies can't help here, and its other services were slowed down.",
  "load.note.asker-full": "The service was faster than these visitors: it can give more pages than this.",
  "load.note.few-answers": "Few pages came: the slowest in a hundred is one or two of them.",
  "load.note.password-unknown":
    "This site asks for a password, and the panel keeps no copy of it: nobody could watch a copy end. Set it again in its Security tab.",
  "load.none": "{target} was never measured under load: opsifier tests load {target}",
  "load.not_supported": "{target} shows no pages of its own, so it can't be measured under load.",
  "load.not_deployed":
    "{target} is not deployed yet, so there is nothing to measure: opsifier deploy {target}",
  "load.not_running": "{target} is stopped, so there is nothing to measure: opsifier start {target}",
  "load.no_domain": "{target} has no domain, so there is no page to open.",
  "load.locked":
    "Every site of this server is locked. Say what the server is for, in Settings, under Purpose.",
  "load.in_production":
    "{target} can't be measured: people depend on it, or on its server. Measure a copy that has a date to go: opsifier duplicate {project} {project}-try --expires 1d",
  "load.next": "One of them in full: opsifier tests loads {target} --run <id>",
} as const;

export const loadFr: Record<keyof typeof loadEn, string> = {
  "flag.loadVisitors": "Combien de visiteurs demandent des pages à la fois, chacun dès qu'il a la précédente",
  "flag.loadSeconds": "Pendant combien de temps, pour chaque nombre d'exemplaires",
  "flag.loadCopies":
    "Combien d'exemplaires du service tournent, une mesure après l'autre : 1,2 sans cette option, et 1,2,2,1 pour faire l'aller et le retour",
  "flag.loadUncached":
    "Donner à chaque demande une adresse à elle, pour qu'aucun cache n'ait déjà la réponse",
  "flag.loadNoStop":
    "Laisser tourner tous les exemplaires, sans regarder ce que voient les visiteurs quand l'un s'arrête d'un coup",
  "flag.loadConfirm":
    "Le nom du service : ses exemplaires s'arrêtent, et son serveur travaille beaucoup pendant ce temps",

  "confirm.load":
    "{target} va tourner avec {copies} tour à tour, et {visitors} visiteurs pendant {seconds} secondes à chaque fois.",
  "confirm.loadStop":
    "Un exemplaire s'arrête ensuite d'un coup, comme dans une panne : s'il est seul, le site disparaît.",
  "confirm.loadHow":
    "Il en tourne ensuite autant que maintenant. À ne jamais faire sur un site dont des gens dépendent. Ajoutez --confirm {service} pour continuer.",

  "usage.loadCopies": "--copies prend des nombres séparés par des virgules, comme 1,2. Reçu : {value}",

  "col.copies": "EXEMPLAIRES",
  "col.perSecond": "PAGES/S",
  "col.half": "MOITIÉ EN",
  "col.most": "95 % EN",
  "col.nearlyAll": "99 % EN",
  "col.failed": "ÉCHECS",
  "col.memory": "MÉMOIRE",
  "col.cores": "CŒURS",
  "col.away": "SANS PAGE",
  "col.back": "REVENU EN",
  "col.measured": "MESURÉ LE",
  "col.asked": "DEMANDÉ",

  "load.queued": "{target} : mesure en attente, action {action} ({status}). Elle aura cet identifiant.",
  "load.headline":
    "{target} sous charge, {time} : {visitors} visiteurs pendant {seconds} secondes à chaque fois.",
  "load.uncached": "Chaque demande avait une adresse à elle, qu'aucun cache ne connaissait.",
  "load.simulated": "Ce panneau tourne sans Docker : ces chiffres sont inventés.",
  "load.failed": "Cette mesure n'est pas allée au bout : opsifier action {id} dit pourquoi.",
  "load.running": "Cette mesure continue : voici ses chiffres pour l'instant.",
  "load.nothing": "Elle n'a aucun chiffre à donner.",
  "load.stops": "Quand un exemplaire s'arrête d'un coup, vu par quatre visiteurs :",
  "load.never": "jamais",
  "load.notBack": "pas à temps",
  "load.pages": "Page par page, 95 % en :",
  "load.failures": "Avec {copies}, à la place d'une page : {failures}.",
  "load.failure": "{what} ({count})",
  "load.timeout": "aucune réponse",
  "load.cut": "connexion coupée",
  "load.ended": "Avec {copies}, {ended} s'est arrêté sous la charge : {reason}.",
  "load.copy": "1 exemplaire",
  "load.copies": "{count} exemplaires",
  "load.reason.memory_limit": "toute la mémoire permise était prise",
  "load.reason.server_memory": "le serveur n'avait plus de mémoire",
  "load.reason.unhealthy": "son contrôle de santé échouait trop souvent",
  "load.reason.other": "opsifier logs {target} dit peut-être pourquoi",
  "load.note.emulated":
    "Ce service n'est pas fait pour le processeur de son serveur, qui doit en imiter un autre : il est plus rapide sur le sien.",
  "load.note.server-full":
    "Le serveur n'avait plus de processeur à donner : plus d'exemplaires n'y changent rien, et ses autres services ont été ralentis.",
  "load.note.asker-full":
    "Le service était plus rapide que ces visiteurs : il peut donner plus de pages que cela.",
  "load.note.few-answers":
    "Peu de pages sont venues : la plus lente sur cent tient à une ou deux d'entre elles.",
  "load.note.password-unknown":
    "Ce site demande un mot de passe dont le panneau n'a pas de copie : personne n'a pu regarder un exemplaire s'arrêter. Redonnez-le dans son onglet Sécurité.",
  "load.none": "{target} n'a jamais été mesuré sous charge : opsifier tests load {target}",
  "load.not_supported": "{target} n'a pas de pages à montrer, et ne peut donc pas être mesuré sous charge.",
  "load.not_deployed":
    "{target} n'est pas encore déployé, il n'y a donc rien à mesurer : opsifier deploy {target}",
  "load.not_running": "{target} est arrêté, il n'y a donc rien à mesurer : opsifier start {target}",
  "load.no_domain": "{target} n'a pas de domaine, il n'y a donc pas de page à ouvrir.",
  "load.locked":
    "Tous les sites de ce serveur sont fermés. Dites à quoi sert le serveur, dans Réglages, Rôle du serveur.",
  "load.in_production":
    "{target} ne peut pas être mesuré : des gens dépendent de lui, ou de son serveur. Mesurez une copie qui a une date de fin : opsifier duplicate {project} {project}-essai --expires 1d",
  "load.next": "L'une d'elles en entier : opsifier tests loads {target} --run <id>",
};
