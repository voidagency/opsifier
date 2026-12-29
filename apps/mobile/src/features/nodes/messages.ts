import type { Shape } from "../../i18n/translate";

export const en = {
  main: "Main server",
  shut: {
    away: "Can't be reached for now",
    outdated: "Not in the panel's version yet",
    closed: "Takes nothing new for now",
  },
};

export const fr: Shape<typeof en> = {
  main: "Serveur principal",
  shut: {
    away: "Injoignable pour l'instant",
    outdated: "Pas encore dans la version du panneau",
    closed: "Ne prend rien de nouveau pour l'instant",
  },
};
