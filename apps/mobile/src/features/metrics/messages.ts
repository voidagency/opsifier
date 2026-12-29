import type { Shape } from "../../i18n/translate";

export const en = {
  title: "Figures",
  cpu: "Processor",
  memory: "Memory",
  network: "Network",
  disk: "Disk",
  in: "In",
  out: "Out",
  peak: "highest",
  perSecond: "{{bytes}}/s",
  nothing: "Nothing was measured over this time.",
  ranges: { "4h": "4 hours", "24h": "24 hours", "48h": "2 days", "7d": "7 days" },
  note: "An average over each interval. An interval nobody measured stays empty.",
  simulated: "These figures are made up: this panel runs with its simulated driver.",
};

export const fr: Shape<typeof en> = {
  title: "Mesures",
  cpu: "Processeur",
  memory: "Mémoire",
  network: "Réseau",
  disk: "Disque",
  in: "Entrant",
  out: "Sortant",
  peak: "maximum",
  perSecond: "{{bytes}}/s",
  nothing: "Rien n'a été mesuré sur cette période.",
  ranges: { "4h": "4 heures", "24h": "24 heures", "48h": "2 jours", "7d": "7 jours" },
  note: "Moyenne sur chaque intervalle. Un intervalle sans mesure reste vide.",
  simulated: "Ces chiffres sont inventés : ce panneau fonctionne avec son pilote simulé.",
};
