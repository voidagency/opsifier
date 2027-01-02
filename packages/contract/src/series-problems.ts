import type { SeriesLanguage } from "./series-report";

/**
 * All that a recipe can be refused for, as the panel says it, then in French: one wording for the command line and for
 * the page. `{}` stands for what changes from one to the next.
 */
export const seriesProblems: ReadonlyArray<readonly [said: string, french: string]> = [
  // Of the text.
  ["This can't be read as YAML: {}", "Ceci n'est pas du YAML : {}"],
  ["This name is there twice", "Ce nom y est deux fois"],
  ["Only one recipe at a time", "Une seule recette à la fois"],
  ["Indent with spaces, not with tabs", "Décalez avec des espaces, pas avec des tabulations"],
  [
    "This line is not lined up with the others: look at the spaces before it",
    "Cette ligne n'est pas alignée avec les autres : regardez les espaces devant elle",
  ],
  [
    "Something is not closed here, such as a quote or a bracket",
    "Quelque chose n'est pas fermé ici, comme un guillemet ou un crochet",
  ],
  ["Put quotes around {}", "Mettez des guillemets autour de {}"],
  [
    "Nothing stands for something else here: write it out in full",
    "Rien ne peut en remplacer un autre ici : écrivez-le en entier",
  ],
  // Of a field, whichever it is.
  ["Required", "À remplir"],
  ["Nothing in a recipe has this name", "Rien ne porte ce nom dans une recette"],
  [
    "Write a list: a line each, with a dash first",
    "Écrivez une liste : une ligne chacun, avec un tiret devant",
  ],
  ["Write its fields: a line each", "Écrivez ses champs : une ligne chacun"],
  ["Write only text", "Écrivez seulement du texte"],
  ["Write true or false", "Écrivez true ou false"],
  ["This is too long", "C'est trop long"],
  ["Only one line", "Une seule ligne"],
  // Of the recipe as a whole.
  ["Write copies or services", "Écrivez copies ou services"],
  ["Name at least one project", "Nommez au moins un projet"],
  ["At most {} projects", "{} projets au plus"],
  ["A project is there twice", "Un projet y est deux fois"],
  ["Must be at most 40 characters", "40 caractères au plus"],
  ["Use lowercase letters, digits and dashes", "Utilisez des minuscules, des chiffres et des tirets"],
  ["Must start and end with a letter or digit", "Doit commencer et finir par une lettre ou un chiffre"],
  ["At most {} values", "{} valeurs au plus"],
  ["The panel gives this one itself", "Le panneau donne lui-même celle-ci"],
  [
    "Use small letters, digits and underscores, starting with a letter",
    "Utilisez des minuscules, des chiffres et des tirets bas, en commençant par une lettre",
  ],
  ["At most {} steps", "{} étapes au plus"],
  ["Add at least one check", "Ajoutez au moins un contrôle"],
  ["At most {} checks", "{} contrôles au plus"],
  ["Another check has this name", "Un autre contrôle porte ce nom"],
  [
    "Only copies are changed: the services stay as they are",
    "Seules les copies sont changées : les services restent comme ils sont",
  ],
  ["There is no copy to keep", "Il n'y a pas de copie à garder"],
  [
    "On the services themselves, only a script they have already can run: name it under run",
    "Sur les services eux-mêmes, seul un script qu'ils ont déjà peut tourner : nommez-le sous run",
  ],
  // Of a step or a check.
  [
    "Say one thing to do: start, script, image or file",
    "Dites une seule chose à faire : start, script, image ou file",
  ],
  ["Name at least one service", "Nommez au moins un service"],
  ["At most {} services", "{} services au plus"],
  ["Say in which service", "Dites dans quel service"],
  ["Name the services to start under start", "Nommez les services à démarrer sous start"],
  ["A file goes with its content", "Un fichier va avec son contenu"],
  ["Only a script takes a time", "Seul un script prend une durée"],
  ["Must be a whole number of minutes", "Écrivez un nombre entier de minutes"],
  ["At least one minute", "Une minute au moins"],
  ["At most {} minutes", "{} minutes au plus"],
  [
    "Say one thing to check with: script, run, pages, firstVisit, signIn or contentPolicy",
    "Dites une seule façon de contrôler : script, run, pages, firstVisit, signIn ou contentPolicy",
  ],
  ["At most 30", "30 au plus"],
  [
    "A recipe is kept: no password of the services themselves goes in it. Sign in on copies, or from the Tests tab",
    "Une recette est gardée : aucun mot de passe des services eux-mêmes n'y va. Connectez-vous sur des copies, ou depuis l'onglet Tests",
  ],
  ["Only a script written here takes a time", "Seul un script écrit ici prend une durée"],
  ["Start with a slash, such as /contact", "Commencez par une barre oblique, comme /contact"],
  ["Add at least one page", "Ajoutez au moins une page"],
  ["At most {} pages", "{} pages au plus"],
  // Of what the projects have.
  ["There is no project {}", "Il n'y a pas de projet {}"],
  ["There is no service {} in {}", "Il n'y a pas de service {} dans {}"],
  ["There is no value for {} in {}", "Il n'y a pas de valeur pour {} dans {}"],
  ['In a script, write "{}" instead of {}', 'Dans un script, écrivez "{}" au lieu de {}'],
];

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const patterns = seriesProblems.map(([said, french]) => ({
  said: new RegExp(`^${said.split("{}").map(escaped).join("(.+?)")}$`),
  french: french.split("{}"),
}));

function inFrench(line: string): string {
  for (const { said, french } of patterns) {
    const found = said.exec(line);
    if (found !== null) {
      return french.map((part, index) => (index === 0 ? part : `${found[index] ?? ""}${part}`)).join("");
    }
  }
  return line;
}

/**
 * What is wrong with a recipe, in the language of whoever reads it: a line for each thing, when there are several at one
 * place. What has no words of its own is said as it came.
 */
export const seriesProblem = (message: string, language: SeriesLanguage): string =>
  language === "en" ? message : message.split("\n").map(inFrench).join("\n");
