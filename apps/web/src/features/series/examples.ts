import type { SeriesLanguage } from "@opsifier/contract";

/** What a new recipe begins as: one that says what each of its parts is for, to be written over. */
export const recipeExamples: Record<SeriesLanguage, string> = {
  en: `name: Labels of the contact form
# ticket: "71234"

# One project on each line, with values of its own when it isn't like the others.
projects:
  - shop
  - project: blog
    values: { site: front }
values:
  site: web

# Each project is copied, and the checks run in the copy.
checks:
  - name: Pages
    in: "{{site}}"
    pages: [/, /contact]
  - name: Form
    in: "{{site}}"
    script: |
      # A line for each point: "ok - what holds", or "not ok - what doesn't".
      page=$(curl -fsS http://localhost/contact)
      case $page in
        *'<label'*) echo "ok - its fields have labels" ;;
        *) echo "not ok - its fields have labels" ;;
      esac

# What is changed then, before the same checks run again. Take it out when there is nothing to change.
change:
  - in: "{{site}}"
    image: registry.example.com/site:2.4.1
`,
  fr: `name: Étiquettes du formulaire de contact
# ticket: "71234"

# Un projet par ligne, avec des valeurs à lui quand il n'est pas comme les autres.
projects:
  - boutique
  - project: blog
    values: { site: front }
values:
  site: web

# Chaque projet est copié, et les contrôles tournent dans la copie.
checks:
  - name: Pages
    in: "{{site}}"
    pages: [/, /contact]
  - name: Formulaire
    in: "{{site}}"
    script: |
      # Une ligne par point : "ok - ce qui tient", ou "not ok - ce qui ne tient pas".
      page=$(curl -fsS http://localhost/contact)
      case $page in
        *'<label'*) echo "ok - ses champs ont une étiquette" ;;
        *) echo "not ok - ses champs ont une étiquette" ;;
      esac

# Ce qui est changé ensuite, avant de refaire les mêmes contrôles. À enlever s'il n'y a rien à changer.
change:
  - in: "{{site}}"
    image: registry.example.com/site:2.4.1
`,
};
