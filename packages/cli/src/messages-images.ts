/** Words of `opsifier images`: what the registries of the panel give to its own projects. */
export const imagesEn = {
  "cmd.images":
    "List the images a project can take from the panel's registries, the versions of one, or who a registry is open to",
  "flag.searchImages": "Only the images whose name contains this",
  "col.images": "IMAGES",
  "col.sent": "SENT",
  "col.processors": "PROCESSORS",
  "images.everyProject": "Every project",
  "images.aRegistry": "A registry of this panel",
  "images.more": "{count} more. Add -n {found} to see them all.",
  "images.stopped": "{registry} is stopped: its images are not in the list.",
  "images.silent": "{registry} doesn't answer: its images are not in the list.",
  "images.no-address": "{registry} has no address in HTTPS: its images can't be taken yet.",
  "images.hidden": "Open to projects you have no part in: {count}.",
  "images.missing": "No answer from {servers}: the services there are not counted.",
  "images.ofOriginal":
    "{target} is a copy of {original}. What that one opens to the projects is open here too, once this copy takes its place.",
  "empty.openRegistries":
    "No registry of this panel is open to {project}. Whoever maintains one can open it, on its Accesses tab.",
  "empty.imagesToPull": "The registries open to {project} have no image it can take yet.",
  "empty.imagesFound": "No image of that name for {project}.",
  "empty.registryShares":
    "{target} is open to no project of this panel yet. Whoever maintains it can open it, on its Accesses tab.",
  "hint.imageNotShared": "opsifier images <project> lists those it can take with no password.",
};

export const imagesFr: Record<keyof typeof imagesEn, string> = {
  "cmd.images":
    "Lister les images qu'un projet peut prendre dans les registres du panneau, les versions de l'une, ou à qui un registre est ouvert",
  "flag.searchImages": "Seulement les images dont le nom contient ce texte",
  "col.images": "IMAGES",
  "col.sent": "ENVOYÉE",
  "col.processors": "PROCESSEURS",
  "images.everyProject": "Tous les projets",
  "images.aRegistry": "Un registre de ce panneau",
  "images.more": "Encore {count}. Ajoutez -n {found} pour les voir toutes.",
  "images.stopped": "{registry} est arrêté : ses images ne sont pas dans la liste.",
  "images.silent": "{registry} ne répond pas : ses images ne sont pas dans la liste.",
  "images.no-address":
    "{registry} n'a pas d'adresse en HTTPS : ses images ne peuvent pas encore être prises.",
  "images.hidden": "Ouvert à des projets dont vous ne faites pas partie : {count}.",
  "images.missing": "Pas de réponse de {servers} : les services qui y tournent ne sont pas comptés.",
  "images.ofOriginal":
    "{target} est une copie de {original}. Ce que l'original ouvre aux projets le sera ici aussi, une fois que cette copie aura pris sa place.",
  "empty.openRegistries":
    "Aucun registre de ce panneau n'est ouvert à {project}. La personne qui en tient un peut l'ouvrir, dans son onglet Accès.",
  "empty.imagesToPull": "Les registres ouverts à {project} n'ont pas encore d'image qu'il peut prendre.",
  "empty.imagesFound": "Aucune image de ce nom pour {project}.",
  "empty.registryShares":
    "{target} n'est ouvert à aucun projet de ce panneau pour l'instant. La personne qui le tient peut l'ouvrir, dans son onglet Accès.",
  "hint.imageNotShared": "opsifier images <projet> liste celles qu'il peut prendre sans mot de passe.",
};
