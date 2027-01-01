/** The texts of the copies of a project made for a program to try something in. */
export const sandboxesEn = {
  "cmd.sandboxes":
    "List the copies of projects made for a program to try something in, and what may be copied",
  "cmd.sandbox": "Show one of them, have one made of a project, or remove one with all it holds",

  "flag.sandboxHours": "How many hours it lasts. Without it, what the panel's settings say",
  "flag.closedNetwork":
    "Close its network for good: what runs in it reaches neither the Internet, nor a mail server, nor the rest of the server",
  "flag.openNetwork": "Leave the copy of a project on a closed network free to reach the outside",

  "field.project": "Project",
  "col.copyOf": "COPY OF",
  "col.askedBy": "ASKED FOR BY",
  "col.goes": "GOES",

  "usage.networkBothWays": "--closed-network and --open-network say opposite things: keep one.",
  "usage.closedExisting":
    "{project} is there already, and the network of a project is closed when it is made: --closed-network goes with a new one.",
  "confirm.sandboxEnd":
    "This removes {sandbox} now, its data and its files with it, and nothing of it can be brought back. Add --yes to go ahead.",

  "empty.sandboxModels": "No project may be copied into one yet.",
  "empty.sandboxes": "There is none now.",

  "sandbox.panelIsOn":
    "Sandboxes may be made on this panel, {limit} at once at most ({held} now), for {defaultHours} h unless said otherwise and {maxHours} h at most.",
  "sandbox.panelIsOff": "Sandboxes are off on this panel. An administrator turns them on in its settings.",
  "sandbox.models": "What may be copied: {models}",
  "sandbox.problem.empty": "no service in it",
  "sandbox.problem.several_servers": "on several servers",
  "sandbox.problem.production": "something in it is in production",
  "sandbox.problem.sandbox": "a sandbox itself",
  "sandbox.problem.stack": "holds a Compose stack",
  "sandbox.problem.registry": "holds an image registry",
  "sandbox.problem.reaches_server": "one of its services has access to the server",
  "sandbox.problem.outside": "one of its services works in data that is not in it",
  "sandbox.state.making": "being made",
  "sandbox.state.ready": "ready",
  "sandbox.state.failed": "failed",
  "sandbox.state.ending": "going",
  "sandbox.state.ended": "gone",
  "sandbox.copyOf": "Copy of",
  "sandbox.stands": "State",
  "sandbox.why": "Reason",
  "sandbox.askedBy": "Asked for by",
  "sandbox.goes": "Goes",
  "sandbox.went": "Went",
  "sandbox.id": "Id",
  "sandbox.asked": "{project}: copy of {model} under way. It goes by itself on {date}.",
  "sandbox.look": "Its state: opsifier sandbox {project}",
  "sandbox.next": "What is in it: opsifier services {project}",
  "sandbox.following": "{project} is being made. Stopping here leaves it going on.",
  "sandbox.detached": "Stopped waiting for {action}. It goes on at the panel.",
  "sandbox.gaveUp": "The panel has been out of reach for too long. {action} may still go on there.",
  "sandbox.failed": "{project} could not be made: {reason}",
  "sandbox.removedFirst": "{project} was removed before it was ready.",
  "sandbox.ending": "{project} is being removed, with all it holds.",
  "sandbox.gone": "Nothing is left of {project}.",
} as const;

export const sandboxesFr: Record<keyof typeof sandboxesEn, string> = {
  "cmd.sandboxes":
    "Lister les copies de projets faites pour qu'un programme y essaie quelque chose, et ce qui peut être copié",
  "cmd.sandbox":
    "En montrer une, en faire faire une d'un projet, ou en supprimer une avec tout ce qu'elle contient",

  "flag.sandboxHours": "Combien d'heures il dure. Sans cette option, ce que disent les réglages du panneau",
  "flag.closedNetwork":
    "Fermer son réseau pour de bon : ce qui y tourne n'atteint ni Internet, ni un serveur de courriel, ni le reste du serveur",
  "flag.openNetwork": "Laisser la copie d'un projet au réseau fermé atteindre l'extérieur",

  "field.project": "Projet",
  "col.copyOf": "COPIE DE",
  "col.askedBy": "DEMANDÉ PAR",
  "col.goes": "PART",

  "usage.networkBothWays":
    "--closed-network et --open-network disent le contraire l'un de l'autre : gardez-en un.",
  "usage.closedExisting":
    "{project} existe déjà, et le réseau d'un projet se ferme à sa création : --closed-network va avec un nouveau projet.",
  "confirm.sandboxEnd":
    "Ceci supprime {sandbox} maintenant, avec ses données et ses fichiers, et rien ne pourra être récupéré. Ajoutez --yes pour continuer.",

  "empty.sandboxModels": "Aucun projet ne peut encore y être copié.",
  "empty.sandboxes": "Aucun pour l'instant.",

  "sandbox.panelIsOn":
    "Ce panneau permet les bacs à sable, {limit} à la fois au plus ({held} en ce moment), pour {defaultHours} h sauf indication contraire et {maxHours} h au plus.",
  "sandbox.panelIsOff":
    "Les bacs à sable sont coupés sur ce panneau. Un administrateur les permet dans ses réglages.",
  "sandbox.models": "Ce qui peut être copié : {models}",
  "sandbox.problem.empty": "aucun service",
  "sandbox.problem.several_servers": "sur plusieurs serveurs",
  "sandbox.problem.production": "quelque chose y est en production",
  "sandbox.problem.sandbox": "déjà un bac à sable",
  "sandbox.problem.stack": "contient une pile Compose",
  "sandbox.problem.registry": "contient un registre d'images",
  "sandbox.problem.reaches_server": "un de ses services a accès au serveur",
  "sandbox.problem.outside": "un de ses services travaille dans des données qui n'y sont pas",
  "sandbox.state.making": "en création",
  "sandbox.state.ready": "prêt",
  "sandbox.state.failed": "échec",
  "sandbox.state.ending": "en suppression",
  "sandbox.state.ended": "parti",
  "sandbox.copyOf": "Copie de",
  "sandbox.stands": "État",
  "sandbox.why": "Raison",
  "sandbox.askedBy": "Demandé par",
  "sandbox.goes": "Part",
  "sandbox.went": "Parti",
  "sandbox.id": "Identifiant",
  "sandbox.asked": "{project} : copie de {model} en cours. Elle part d'elle-même le {date}.",
  "sandbox.look": "Son état : opsifier sandbox {project}",
  "sandbox.next": "Ce qu'il contient : opsifier services {project}",
  "sandbox.following": "{project} est en création. S'arrêter ici ne l'interrompt pas.",
  "sandbox.detached": "Fin de l'attente de {action}. Le travail continue sur le panneau.",
  "sandbox.gaveUp":
    "Le panneau est hors d'atteinte depuis trop longtemps. {action} continue peut-être là-bas.",
  "sandbox.failed": "{project} n'a pas pu être créé : {reason}",
  "sandbox.removedFirst": "{project} a été supprimé avant d'être prêt.",
  "sandbox.ending": "{project} est en cours de suppression, avec tout ce qu'il contient.",
  "sandbox.gone": "Il ne reste rien de {project}.",
};
