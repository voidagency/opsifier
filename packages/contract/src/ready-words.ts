import type { ReadyCheck, ReadyPoint, ReadyPointCode, ReadyReason } from "./ready-checks";

/**
 * What the ready-made checks look at, and why a point came to what it did, in one plain sentence each. It is here, and
 * not in the dictionary of an app, because the panel, the web app, the phone and the command line all say it.
 */
export type ReadyLanguage = "en" | "fr";

const CHECKS: Record<ReadyLanguage, Record<ReadyCheck, string>> = {
  en: {
    "first-visit": "First visit and cookies",
    "sign-in": "Sign-in with a code",
    "content-policy": "Content policy",
  },
  fr: {
    "first-visit": "Première visite et cookies",
    "sign-in": "Connexion avec un code",
    "content-policy": "Politique de contenu",
  },
};

const POINTS: Record<ReadyLanguage, Record<ReadyPointCode, string>> = {
  en: {
    "pages-open": "The pages open",
    "nothing-kept-before": "Before a choice, no measurement tool keeps anything in the browser",
    "nothing-sent-before": "Before a choice, nothing is sent to a measurement tool",
    "no-tool-before": "Before a choice, no measurement tool is loaded",
    "no-other-site-before": "Before a choice, no other site is called",
    asked: "The visitor is asked to choose",
    "can-refuse": "Refusing is offered next to accepting",
    "nothing-kept-refused": "After a refusal, no measurement tool keeps anything in the browser",
    "nothing-sent-refused": "After a refusal, nothing is sent to a measurement tool",
    "refusal-remembered": "After a refusal, the visitor is not asked again",
    "measures-accepted": "Once accepted, the measurement tools start",
    "closed-to-visitors": "The page is closed to who is not signed in",
    "needs-a-code": "The password alone does not open it",
    "refuses-a-wrong-code": "A wrong code does not open it",
    "opens-with-the-code": "The right code opens it",
    "has-a-policy": "The page has a content policy",
    "nothing-refused": "Nothing that the page uses is refused",
    "refuses-a-slipped-script": "A script slipped into the page is refused",
  },
  fr: {
    "pages-open": "Les pages s'ouvrent",
    "nothing-kept-before": "Avant tout choix, aucun outil de mesure ne garde rien dans le navigateur",
    "nothing-sent-before": "Avant tout choix, rien n'est envoyé à un outil de mesure",
    "no-tool-before": "Avant tout choix, aucun outil de mesure n'est chargé",
    "no-other-site-before": "Avant tout choix, aucun autre site n'est appelé",
    asked: "On demande son choix au visiteur",
    "can-refuse": "Refuser est proposé à côté d'accepter",
    "nothing-kept-refused": "Après un refus, aucun outil de mesure ne garde rien dans le navigateur",
    "nothing-sent-refused": "Après un refus, rien n'est envoyé à un outil de mesure",
    "refusal-remembered": "Après un refus, on ne redemande pas au visiteur",
    "measures-accepted": "Une fois acceptés, les outils de mesure démarrent",
    "closed-to-visitors": "La page est fermée à qui n'est pas connecté",
    "needs-a-code": "Le mot de passe seul ne l'ouvre pas",
    "refuses-a-wrong-code": "Un code faux ne l'ouvre pas",
    "opens-with-the-code": "Le bon code l'ouvre",
    "has-a-policy": "La page a une politique de contenu",
    "nothing-refused": "Rien de ce que la page emploie n'est refusé",
    "refuses-a-slipped-script": "Un script glissé dans la page est refusé",
  },
};

const REASONS: Record<ReadyLanguage, Record<ReadyReason, string>> = {
  en: {
    "page-failed": "The page did not open.",
    "out-of-time": "Time ran out before this page was opened. Name fewer pages.",
    "not-loaded":
      "A tool did not load here, so what it would keep or send can't be seen. That is so in a project whose network is closed, and where the address of the tool is wrong.",
    "without-consent":
      "What is sent says itself that nobody agreed (gcs=G100): no cookie goes with it, but it leaves all the same. Allow “Google consent mode” if that is what is wanted.",
    "only-manager": "A tag manager is loaded. It measures nothing by itself: it starts the others.",
    "no-banner": "No button to accept or refuse was found.",
    "no-refusal": "There is a button to accept, and none to refuse next to it.",
    "asked-again": "The question is back on the page opened after the refusal.",
    "nothing-after": "Nothing starts once the visitor has accepted: the site measures nobody.",
    "no-tool": "No measurement tool was seen on this site.",
    "page-open":
      "It opens to anybody, so it proves nothing. Choose a page that only somebody signed in can open.",
    "no-form": "The fields for the name and the password were not found.",
    "password-enough": "The page opens with the password alone.",
    "form-again":
      "The sign-in page came back: the password may be wrong, or the account refused. Read what the site says.",
    "no-code-field": "No field for a code came after the password.",
    "refused-as-told": "The site refuses an account that has no second step, in the words that were given.",
    "wrong-code-enough": "The page opens after a wrong code.",
    "no-key": "No authenticator key was given, so no code was typed.",
    "still-closed": "The page stays closed after the right code. Check the account, its key, and the page.",
    "no-policy": "The page comes without a content policy.",
    "only-reported": "The policy only reports: browsers refuse nothing yet.",
    "policy-tried": "This is the policy that was given to try, and not the site's own.",
    "policy-enforced": "The site only reports on this policy. This browser was held to it.",
    "would-be-refused": "These would be refused if the policy were enforced.",
    "inline-allowed":
      "The policy lets a script written in the page run, whoever wrote it there: it does not protect from a script slipped in.",
  },
  fr: {
    "page-failed": "La page ne s'est pas ouverte.",
    "out-of-time": "Le temps a manqué avant d'ouvrir cette page. Nommez moins de pages.",
    "not-loaded":
      "Un outil ne s'est pas chargé ici : ce qu'il garderait ou enverrait ne peut pas se voir. C'est le cas dans un projet au réseau fermé, et quand l'adresse de l'outil est fausse.",
    "without-consent":
      "L'envoi dit lui-même que personne n'a accepté (gcs=G100) : aucun cookie avec, mais il part quand même. Permettez « Google consent mode » si c'est voulu.",
    "only-manager":
      "Un gestionnaire de balises est chargé. Il ne mesure rien lui-même : il démarre les autres.",
    "no-banner": "Aucun bouton pour accepter ou refuser n'a été trouvé.",
    "no-refusal": "Il y a un bouton pour accepter, et aucun pour refuser à côté.",
    "asked-again": "La question revient sur la page ouverte après le refus.",
    "nothing-after": "Rien ne démarre une fois que le visiteur a accepté : le site ne mesure personne.",
    "no-tool": "Aucun outil de mesure n'a été vu sur ce site.",
    "page-open":
      "Elle s'ouvre à tout le monde, donc elle ne prouve rien. Choisissez une page réservée aux personnes connectées.",
    "no-form": "Les champs du nom et du mot de passe n'ont pas été trouvés.",
    "password-enough": "La page s'ouvre avec le mot de passe seul.",
    "form-again":
      "La page de connexion est revenue : le mot de passe est peut-être faux, ou le compte refusé. Lisez ce que dit le site.",
    "no-code-field": "Aucun champ pour un code n'est venu après le mot de passe.",
    "refused-as-told": "Le site refuse un compte sans seconde étape, avec les mots indiqués.",
    "wrong-code-enough": "La page s'ouvre après un code faux.",
    "no-key": "Aucune clé d'authentification n'a été donnée : aucun code n'a été tapé.",
    "still-closed": "La page reste fermée après le bon code. Vérifiez le compte, sa clé et la page.",
    "no-policy": "La page arrive sans politique de contenu.",
    "only-reported": "La politique ne fait qu'observer : les navigateurs ne refusent encore rien.",
    "policy-tried": "C'est la politique donnée pour l'essai, et non celle du site.",
    "policy-enforced": "Le site ne fait qu'observer cette politique. Ce navigateur l'a appliquée.",
    "would-be-refused": "Ceci serait refusé si la politique était appliquée.",
    "inline-allowed":
      "La politique laisse passer un script écrit dans la page, quel que soit son auteur : elle ne protège pas d'un script glissé.",
  },
};

export const readyCheckName = (check: ReadyCheck, language: ReadyLanguage): string => CHECKS[language][check];

/** What a point holds to be true, whatever came of it, with the page it is about. */
export function readyPointName(
  { code, page }: Pick<ReadyPoint, "code" | "page">,
  language: ReadyLanguage,
): string {
  const name = POINTS[language][code];
  return page === null ? name : language === "fr" ? `${page} : ${name}` : `${page}: ${name}`;
}

export const readyReasonText = (reason: ReadyReason, language: ReadyLanguage): string =>
  REASONS[language][reason];
