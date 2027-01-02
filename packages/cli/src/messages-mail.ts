/** Words of `opsifier mail`, and of the copies whose mail is held. */

export const mailEn = {
  "cmd.mail": "Read the mail of a project, held instead of sent",
  "flag.mailTo": "Only what is for an address that has this in it, blind copies included",
  "flag.mailFrom": "Only what comes from an address that has this in it",
  "flag.mailSubject": "Only what has this in its subject",
  "flag.mailSince": "Only what came since: 10m, 2h, or a moment such as 2026-12-31T08:00:00Z",
  "flag.mailLimit": "How many to list, the latest first. 50 when not given, 500 at most",
  "flag.mailHtml": "The page of the message, as it was written, instead of its text",
  "flag.mailOutput": "Save the whole message as it came, in a file that isn't there yet",
  "flag.mailTimeout": "How many seconds to wait for it. 60 when not given",
  "flag.mailHost":
    "A mail server to answer for. Those that the variables of the project name, when not given",
  "flag.mailRestart":
    "Then restart what runs since before the mailbox answered, and may still send for real. Each runs the version it runs now",
  "flag.holdMail":
    "Give the copy a mailbox before anything in it starts, so that what it sends reaches nobody",
  "usage.mailSince": '"{value}" is no moment to begin from. Write 10m, 2h, or 2026-12-31T08:00:00Z.',
  "usage.mailSeveral": "{project} has several mailboxes. Name one: {mailboxes}",
  "usage.mailOutput": 'Could not write "{file}": {reason}',
  "confirm.mailClear": "This deletes what {target} holds: {total} messages. Add --yes to go on.",
  "empty.mail": "{target} holds no message.",
  "empty.mailMatching": "None of the {total} messages of {target} matches.",
  "mail.none":
    "{project} has no mailbox, so its mail is sent for real. To hold it: opsifier mail hold {project}",
  "mail.col.came": "CAME",
  "mail.col.to": "TO",
  "mail.col.subject": "SUBJECT",
  "mail.col.size": "SIZE",
  "mail.more": "The latest {shown} of {matching}. More with --limit.",
  "mail.leaving": "Not held: {service} sends its mail to {host} ({variable}), for real.",
  "mail.onlyArrivals": "This key can only read: it doesn't see who a message is for, nor what it says.",
  "mail.notInForce":
    "Not held: {target} doesn't answer for {hosts} yet, and what is sent there leaves for real.",
  "mail.nextHold": "To hold that too: opsifier mail hold {target}",
  "mail.nextAddress":
    "A server given by its address is out of reach of a mailbox: in its variable, have it send to {address}, port {port}.",
  "mail.otherServer":
    "Not held: what {services} may send from {node}, where the project has no mailbox, leaves for real. To hold it too: opsifier mail hold {target} --node {node}",
  "mail.field.came": "Came",
  "mail.field.from": "From",
  "mail.field.to": "To",
  "mail.field.cc": "Copy",
  "mail.field.hidden": "Blind copy",
  "mail.field.replyTo": "Reply to",
  "mail.field.subject": "Subject",
  "mail.noPage": "(This message has no page, only text.)",
  "mail.nothing": "(Nothing is written in it.)",
  "mail.links": "Links:",
  "mail.attachments": "Attached:",
  "mail.cut": "It is longer than what is shown. The whole of it is in the file that --output saves.",
  "mail.nextSave": "Save it whole: opsifier mail show {target} {id} --output message.eml",
  "mail.saved": "Saved in {file}",
  "mail.waitStopped": "Stopped waiting for a message.",
  "mail.notCome": "No such message came to {target} in {seconds} seconds. It holds {total}.",
  "mail.cleared": "{target}: {count} messages deleted.",
  "mail.made": "{target} is starting. It keeps what the project sends to {hosts}, and sends none of it.",
  "mail.madeForNone":
    "{target} is starting. No variable of the project names a mail server, so give it to your services yourself: {address}, port {port}, no password and no TLS.",
  "mail.answersAlready": "{target} answers for all that the variables of the project name: {hosts}",
  "mail.ranBefore":
    "Not held yet: {service} runs since before {target} answered for {hosts}, and may still send there for real.",
  "mail.nextRestart": "To restart what is not held yet: opsifier mail hold {target} --restart",
  "mail.thenRestart":
    "What runs already may go on sending for real until it is restarted. Once the mailbox runs: opsifier mail hold {target} --restart",
  "mail.restarting":
    "Restarting to have their mail held: {services}. To see what is held: opsifier mail hold {target}",
  "mail.restarted": "Restarted to have their mail held: {services}",
  "mail.holdingMore": "{target} starts again to answer for {hosts}: action {action} ({status}).",
} as const;

export const mailFr: Record<keyof typeof mailEn, string> = {
  "cmd.mail": "Lire les courriels d'un projet, retenus au lieu de partir",
  "flag.mailTo": "Seulement ce qui est pour une adresse qui contient ceci, copies cachées comprises",
  "flag.mailFrom": "Seulement ce qui vient d'une adresse qui contient ceci",
  "flag.mailSubject": "Seulement ce qui contient ceci dans son objet",
  "flag.mailSince": "Seulement ce qui est arrivé depuis : 10m, 2h, ou un instant comme 2026-12-31T08:00:00Z",
  "flag.mailLimit": "Combien en lister, les derniers d'abord. 50 par défaut, 500 au plus",
  "flag.mailHtml": "La page du courriel, telle qu'elle est écrite, au lieu de son texte",
  "flag.mailOutput":
    "Enregistrer le courriel entier tel qu'il est arrivé, dans un fichier qui n'existe pas encore",
  "flag.mailTimeout": "Combien de secondes l'attendre. 60 par défaut",
  "flag.mailHost":
    "Un serveur de courriel dont prendre la place. Par défaut, ceux que nomment les variables du projet",
  "flag.mailRestart":
    "Redémarrer ensuite ce qui tourne depuis avant que la boîte réponde, et peut encore envoyer pour de vrai. Chacun garde sa version",
  "flag.holdMail":
    "Donner à la copie une boîte aux lettres avant que rien n'y démarre : ce qu'elle envoie n'atteint personne",
  "usage.mailSince": "« {value} » n'est pas un instant de départ. Écrivez 10m, 2h ou 2026-12-31T08:00:00Z.",
  "usage.mailSeveral": "{project} a plusieurs boîtes aux lettres. Nommez-en une : {mailboxes}",
  "usage.mailOutput": "Impossible d'écrire « {file} » : {reason}",
  "confirm.mailClear":
    "Ceci supprime ce que {target} retient : {total} courriels. Ajoutez --yes pour continuer.",
  "empty.mail": "{target} ne retient aucun courriel.",
  "empty.mailMatching": "Aucun des {total} courriels de {target} ne correspond.",
  "mail.none":
    "{project} n'a pas de boîte aux lettres : ses courriels partent pour de vrai. Pour les retenir : opsifier mail hold {project}",
  "mail.col.came": "ARRIVÉ",
  "mail.col.to": "POUR",
  "mail.col.subject": "OBJET",
  "mail.col.size": "TAILLE",
  "mail.more": "Les {shown} derniers sur {matching}. Davantage avec --limit.",
  "mail.leaving": "Pas retenu : {service} envoie ses courriels à {host} ({variable}), pour de vrai.",
  "mail.onlyArrivals":
    "Cette clé ne fait que lire : elle ne voit ni à qui s'adresse un courriel, ni ce qu'il dit.",
  "mail.notInForce":
    "Pas retenu : {target} ne prend pas encore la place de {hosts}, et ce qui y est envoyé part pour de vrai.",
  "mail.nextHold": "Pour les retenir aussi : opsifier mail hold {target}",
  "mail.nextAddress":
    "Une boîte ne peut pas prendre la place d'un serveur donné par son adresse : dans sa variable, faites-le envoyer à {address}, port {port}.",
  "mail.otherServer":
    "Pas retenu : ce que {services} peut envoyer depuis {node}, où le projet n'a pas de boîte, part pour de vrai. Pour le retenir aussi : opsifier mail hold {target} --node {node}",
  "mail.field.came": "Arrivé",
  "mail.field.from": "De",
  "mail.field.to": "Pour",
  "mail.field.cc": "Copie",
  "mail.field.hidden": "Copie cachée",
  "mail.field.replyTo": "Répondre à",
  "mail.field.subject": "Objet",
  "mail.noPage": "(Ce courriel n'a pas de page, seulement du texte.)",
  "mail.nothing": "(Rien n'y est écrit.)",
  "mail.links": "Liens :",
  "mail.attachments": "Pièces jointes :",
  "mail.cut": "Il est plus long que ce qui est montré. Le fichier qu'enregistre --output l'a en entier.",
  "mail.nextSave": "L'enregistrer en entier : opsifier mail show {target} {id} --output message.eml",
  "mail.saved": "Enregistré dans {file}",
  "mail.waitStopped": "Attente d'un courriel arrêtée.",
  "mail.notCome":
    "Aucun courriel de ce genre n'est arrivé à {target} en {seconds} secondes. Elle en retient {total}.",
  "mail.cleared": "{target} : {count} courriels supprimés.",
  "mail.made": "{target} démarre. Elle garde ce que le projet envoie à {hosts}, et n'en envoie rien.",
  "mail.madeForNone":
    "{target} démarre. Aucune variable du projet ne nomme de serveur de courriel : donnez-la vous-même à vos services : {address}, port {port}, sans mot de passe ni TLS.",
  "mail.answersAlready": "{target} prend la place de tout ce que nomment les variables du projet : {hosts}",
  "mail.ranBefore":
    "Pas encore retenu : {service} tourne depuis avant que {target} prenne la place de {hosts}, et peut encore y envoyer pour de vrai.",
  "mail.nextRestart":
    "Pour redémarrer ce qui n'est pas encore retenu : opsifier mail hold {target} --restart",
  "mail.thenRestart":
    "Ce qui tourne déjà peut continuer d'envoyer pour de vrai tant que ce n'est pas redémarré. Une fois la boîte en marche : opsifier mail hold {target} --restart",
  "mail.restarting":
    "Redémarrage en cours, pour retenir leurs courriels : {services}. Pour voir ce qui est retenu : opsifier mail hold {target}",
  "mail.restarted": "Redémarrés, pour retenir leurs courriels : {services}",
  "mail.holdingMore": "{target} redémarre pour prendre la place de {hosts} : action {action} ({status}).",
};
