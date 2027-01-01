/** Words of what `opsifier outside` puts online. How a delivery went is said by the contract, the same everywhere. */

export const outsideDeliveriesEn = {
  "flag.outsideNote": "A ticket, or anything else that says why",
  "flag.outsideSource": "Print the program itself, and nothing else",
  "empty.outsideDeliveries": "No version of {name} was put online from here yet.",
  "outside.field.program": "Program",
  "outside.field.seen": "Last heard of",
  "outside.field.version": "Runs",
  "outside.field.versions": "Versions allowed",
  "outside.field.stepMinutes": "Minutes for a step",
  "outside.field.settleMinutes": "Minutes to be as before",
  "outside.field.key": "Key made",
  "outside.versionAt": "{version}, on {at}",
  "outside.standing.ready": "ready",
  "outside.standing.no_key": "has no key yet",
  "outside.standing.never_seen": "was never heard of",
  "outside.standing.silent": "has not been heard of for some minutes",
  "outside.standing.other_program": "is not the one that is written here",
  "outside.standing.two_servers": "asks from two servers with the same key",
  "outside.canGoBack": "{version} can be brought back.",
  "outside.noWayBack":
    "There is no version of {name} to go back from: only the last one that was put online from here can be undone.",
  "outside.deliveryQueued": "{target}: putting {version} online, action {action} ({status}).",
  "outside.backQueued": "{target}: bringing {version} back, action {action} ({status}).",
  "outside.versionQueued": "{target}: asking which version runs, action {action} ({status}).",
  "outside.program.none": "nobody has written it",
  "outside.program.install":
    "To put it there, on the server of the site, with the account that is to run its steps. The second command waits for the key file: paste it, then Ctrl-D. The fourth shows the program: read it before the fifth puts it in place.",
  "outside.program.cron": "Then add this line with crontab -e:",
  "outside.program.savedFirst":
    "The program of {name} is written. Make its key next: opsifier outside program key",
  "outside.program.saved": "The program of {name} is written. The one on its server {standing}.",
  "outside.program.keyOnce":
    "This is the whole key file of {name}. It is shown once, and the key before it is worth nothing any more.",
  "outside.program.removed":
    "{name} has no program here any more: nothing is put online nor counted. Take the program and its cron line away from its server.",
  "confirm.outsideBack":
    "This brings {name} back from {version} to {previous}. If going back restores data, what the site was given since is lost. Run it again with --yes to confirm.",
  "confirm.outsideProgramRemove":
    "This removes the program of {site} from the panel, and its key. Run it again with --yes to confirm.",
} as const;

export const outsideDeliveriesFr: Record<keyof typeof outsideDeliveriesEn, string> = {
  "flag.outsideNote": "Un ticket, ou tout ce qui dit pourquoi",
  "flag.outsideSource": "Afficher le programme lui-même, et rien d'autre",
  "empty.outsideDeliveries": "Aucune version de {name} n'a encore été mise en ligne d'ici.",
  "outside.field.program": "Programme",
  "outside.field.seen": "Dernières nouvelles",
  "outside.field.version": "Tourne",
  "outside.field.versions": "Versions permises",
  "outside.field.stepMinutes": "Minutes par étape",
  "outside.field.settleMinutes": "Minutes pour redevenir comme avant",
  "outside.field.key": "Clé faite",
  "outside.versionAt": "{version}, le {at}",
  "outside.standing.ready": "prêt",
  "outside.standing.no_key": "n'a pas encore de clé",
  "outside.standing.never_seen": "n'a jamais donné de nouvelles",
  "outside.standing.silent": "ne donne plus de nouvelles depuis quelques minutes",
  "outside.standing.other_program": "n'est pas celui qui est écrit ici",
  "outside.standing.two_servers": "demande depuis deux serveurs avec la même clé",
  "outside.canGoBack": "{version} peut revenir.",
  "outside.noWayBack":
    "Il n'y a pas de version de {name} à annuler : seule la dernière mise en ligne d'ici peut l'être.",
  "outside.deliveryQueued": "{target} : mise en ligne de {version}, action {action} ({status}).",
  "outside.backQueued": "{target} : retour à {version}, action {action} ({status}).",
  "outside.versionQueued": "{target} : on demande quelle version tourne, action {action} ({status}).",
  "outside.program.none": "personne ne l'a écrit",
  "outside.program.install":
    "Pour le poser, sur le serveur du site, avec le compte qui lancera ses étapes. La deuxième commande attend le fichier de clé : collez-le, puis Ctrl-D. La quatrième montre le programme : lisez-le avant que la cinquième le mette en place.",
  "outside.program.cron": "Ajoutez ensuite cette ligne avec crontab -e :",
  "outside.program.savedFirst":
    "Le programme de {name} est écrit. Faites maintenant sa clé : opsifier outside program key",
  "outside.program.saved": "Le programme de {name} est écrit. Celui de son serveur {standing}.",
  "outside.program.keyOnce":
    "Voici tout le fichier de clé de {name}. Il n'est montré qu'une fois, et la clé d'avant ne vaut plus rien.",
  "outside.program.removed":
    "{name} n'a plus de programme ici : plus rien n'est mis en ligne ni compté. Retirez de son serveur le programme et sa ligne cron.",
  "confirm.outsideBack":
    "Cela ramène {name} de {version} à {previous}. Si le retour restaure des données, ce que le site a reçu depuis est perdu. Relancez avec --yes pour confirmer.",
  "confirm.outsideProgramRemove":
    "Cela retire du panneau le programme de {site}, et sa clé. Relancez avec --yes pour confirmer.",
};
