import english from "../../../../web/src/i18n/en/approvals.json";
import englishPurpose from "../../../../web/src/i18n/en/server-purpose.json";
import french from "../../../../web/src/i18n/fr/approvals.json";
import frenchPurpose from "../../../../web/src/i18n/fr/server-purpose.json";

/**
 * A person approves what they read, so it reads the same on the phone as on the web: the words are the web
 * app's own. Its pairs (`range_one`, `range_other`) are only put the way this app writes them.
 */
const wordsOf = (web: typeof english, purpose: typeof englishPurpose) => {
  const {
    range_one,
    range_other,
    otherAddresses_one,
    otherAddresses_other,
    exact_one,
    exact_other,
    andOthers_one,
    andOthers_other,
    notice_one,
    notice_other,
    ...others
  } = web;
  return {
    ...others,
    risks: purpose.allowlist.risks,
    range: { one: range_one, other: range_other },
    otherAddresses: { one: otherAddresses_one, other: otherAddresses_other },
    exact: { one: exact_one, other: exact_other },
    andOthers: { one: andOthers_one, other: andOthers_other },
    notice: { one: notice_one, other: notice_other },
  };
};

/** The web app always is as new as its panel: this is for this app alone to say. */
export const en = {
  ...wordsOf(english, englishPurpose),
  newer:
    "This app is older than the panel, and can't say what comes of this. To approve it, update the app or open the panel in a browser.",
};
export const fr: typeof en = {
  ...wordsOf(french, frenchPurpose),
  newer:
    "Cette application est plus ancienne que le panneau et ne sait pas dire ce que cela entraîne. Pour accepter, mettez-la à jour ou ouvrez le panneau dans un navigateur.",
};
