import english from "../../../web/src/i18n/en/common.json";
import french from "../../../web/src/i18n/fr/common.json";

/**
 * What the panel answers when it refuses, by the code it gives. The words are the web app's own, read
 * from its dictionary: one refusal is then never said in two ways, nor in English to someone who
 * reads French.
 */
export const en = english.apiErrors;
export const fr: typeof en = french.apiErrors;
