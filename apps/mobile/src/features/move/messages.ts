import type { Shape } from "../../i18n/translate";

/** The web interface's own words about a move: what stops it, what it changes, and what happens. */
export const en = {
  button: "Move to another server",
  moving: "On its way to {{to}}",
  serviceMoving: "{{service}} on its way to {{to}}",
  dialog: {
    title: "Move {{project}}",
    description:
      "Everything this project has on {{from}} goes to another server: services, settings, domains and data.",
    serviceDescription:
      "{{service}} goes from {{from}} to another server with its settings, domains and data. The rest of {{project}} stays where it is.",
    to: "To",
    toHint: "The server it will run on.",
    checking: "Checking both servers…",
    again: "Check again",
    submit: "Move to {{to}}",
    nowhere: "No other server takes new services right now.",
    blocked: "Put right what stands in the way first.",
  },
  network: {
    label: "Keep the services of {{project}} connected across servers",
    needed:
      "What moves and what stays call each other. The private network of the project carries it, encrypted.",
    unseen:
      "No call between what moves and what stays was found. One this panel can't read, inside an image for example, would stop working without it.",
  },
  plan: {
    services: "What goes",
    files: "{{size}} of files and data to copy.",
    room: "{{size}} of files and data to copy. {{to}} has {{free}} free.",
    blockers: "To put right first",
    warnings: "What will change",
    away: "The project's sites are away while its data is copied, then answer at the same addresses from {{to}}.",
    serviceAway:
      "{{service}} is away while its data is copied, then answers at the same addresses from {{to}}.",
    restarts: {
      one: "{{services}} calls it: it stops meanwhile, its visitors see a page that says so, and it starts again at the end.",
      other:
        "{{services}} call it: they stop meanwhile, their visitors see a page that says so, and they start again at the end.",
    },
    restart: "{{service}} (on {{server}})",
    sameAddress: "The other services of {{project}} go on calling {{service}} by the same address.",
    back: "If a step fails, everything runs on {{from}} again as before.",
    kept: "The original volumes stay on {{from}}. Delete them from Monitor, in the web interface, once you are sure you no longer need them.",
  },
  notice: {
    title: "{{project}} is on its way to {{to}}",
    description:
      "Nothing in it can be changed until it is there. If a step fails, everything runs on {{from}} again as before.",
    serviceDescription:
      "Nothing in {{project}} can be changed until it is there. If a step fails, it runs on {{from}} again as before.",
    follow: "Follow the move",
  },
  blocker: {
    busy: "Something is under way in this project ({{action}}). Wait until it has ended.",
    compose: "{{service}} is a Compose stack. A stack can't be moved.",
    box: "{{service}} is a box. A box can't be moved.",
    studio: "{{service}} belongs to an app of the Studio, which only works on this server.",
    reaches_server: "{{service}} was given a folder of its server, or rights over it.",
    unsettled: "{{service}} has to be running or stopped. Its state: {{status}}.",
    database_stopped: "{{service}} is stopped, so its data can't be read. Start it.",
    restore_unresolved:
      "A restore of {{service}} did not finish cleanly, and the state of its data is unknown. Settle it, among its backups.",
    undo_unfinished:
      "The last checked deployment of {{undoing}} was being undone, and that did not get to its end. Undo it again, among its deployments in the web interface, to finish.",
    volume_entry:
      "The volume {{volume}} of {{service}} holds a link or a special file, which can't be copied: {{path}}.",
    name_taken: "The other server already has a service {{service}} in this project.",
    address_taken: "The other server already answers on {{address}}.",
    port_taken: "Port {{port}} of the other server is taken.",
    volume_kept:
      "The other server still keeps a volume {{volume}} of an earlier {{service}}. Delete it there, from Monitor in the web interface.",
    disk: "The other server is short of room: this takes {{needed}}, and it has {{free}} left.",
    disk_here:
      "The server it leaves is short of room to export its databases: this takes {{needed}}, and it has {{free}} left.",
    github:
      "{{service}} comes from GitHub, and the other server has no access to it. Give it that access in Settings, Nodes.",
    relay:
      "This server can't pass visitors on to {{node}}: its proxy doesn't answer, neither on port 443 nor through the panel's link. Check that the proxy runs there.",
    private_network:
      "What moves and what stays call each other. Keep them connected across servers, or move them together.",
  },
  warning: {
    starts_empty: "{{service}} starts empty: what this kind of database holds can't be exported.",
    database_down:
      "{{service}} is not running: it is started for as long as its data is read, where nothing can reach it, and arrives stopped.",
    rebuilt: "{{service}} is built again there, from the same code.",
    processor:
      "The processor changes, from {{oldProcessor}} to {{newProcessor}}. What is built from code is built again for the new one.",
    emulated:
      "The image of {{service}} is only made for {{oldProcessor}}. The move gives the other server an emulator for it: it will run, more slowly.",
    processor_unknown:
      "Whether the image of {{service}} is made for {{newProcessor}} could not be found out. If it isn't, the move gives the other server an emulator for it: it will run, more slowly.",
    port: "Port {{port}} will open on the other server, and no longer on this one.",
    pending_changes: "{{service}} has settings that were saved but never deployed. They will be in force.",
    web_tools: "The web tools of {{service}} don't come along. Open them again afterwards.",
    backup_destination:
      "The backups of {{service}} to {{destination}} stop: the other server doesn't have this destination.",
    proxy_settings: "{{host}} uses settings of this server's proxy. The other one has to know them too.",
    imported_certificate:
      "The certificate imported for {{host}} stays on the server it leaves. Import it on the other one too, before this name leads there.",
    name_returns:
      "Visitors of {{address}} go straight to {{server}}. They come through the panel's server again before anything stops: about ten more minutes, with the site up.",
    name_leads_away: "{{address}} leads straight to {{server}}. Point this name to the new server.",
    relay_link:
      "Port 443 of {{node}} doesn't answer this server, so visitors will go through the panel's link. Pages take a little longer, and a few seconds more when the panel restarts. Once this port is open, visitors go straight there.",
    purpose: "The two servers have different purposes: not the same people can see the sites.",
    private_network:
      "The private network of this project is turned on. UDP port {{toPort}} of {{to}}, or {{fromPort}} of {{from}}, has to be open to the other server. The move checks it before it stops anything.",
    apart:
      "{{service}} and {{other}} will be on two servers: each request between them takes longer, and one page can make hundreds.",
    apartBy:
      "{{service}} and {{other}} will be on two servers: each request between them takes about {{milliseconds}} ms more, and one page can make hundreds.",
    reference:
      "{{service}} is given the password of {{database}} by the panel. Once they are on two servers, it keeps today's: if you change that password, write the new one in its environment.",
    not_restarted:
      "{{service}} uses what moves and isn't started again. Restart it if it doesn't find it by itself.",
    not_asked: "{{server}} can't be asked whether something there uses what moves.",
  },
};

export const fr: Shape<typeof en> = {
  button: "Déplacer sur un autre serveur",
  moving: "Part vers {{to}}",
  serviceMoving: "{{service}} part vers {{to}}",
  dialog: {
    title: "Déplacer {{project}}",
    description:
      "Tout ce que ce projet a sur {{from}} part sur un autre serveur : services, réglages, domaines et données.",
    serviceDescription:
      "{{service}} part de {{from}} sur un autre serveur, avec ses réglages, ses domaines et ses données. Le reste de {{project}} reste où il est.",
    to: "Vers",
    toHint: "Le serveur où il va tourner.",
    checking: "Vérification des deux serveurs…",
    again: "Vérifier à nouveau",
    submit: "Déplacer vers {{to}}",
    nowhere: "Aucun autre serveur ne prend de nouveaux services pour l'instant.",
    blocked: "Réglez d'abord ce qui empêche ce déplacement.",
  },
  network: {
    label: "Garder les services de {{project}} reliés d'un serveur à l'autre",
    needed: "Ce qui part et ce qui reste s'appellent. Le réseau privé du projet s'en charge, chiffré.",
    unseen:
      "Aucun appel n'a été trouvé entre ce qui part et ce qui reste. Un appel que ce panneau ne peut pas lire, dans une image par exemple, ne marcherait plus sans lui.",
  },
  plan: {
    services: "Ce qui part",
    files: "{{size}} de fichiers et de données à copier.",
    room: "{{size}} de fichiers et de données à copier. {{to}} a {{free}} de libre.",
    blockers: "À régler d'abord",
    warnings: "Ce qui va changer",
    away: "Les sites du projet sont coupés pendant la copie, puis reviennent aux mêmes adresses depuis {{to}}.",
    serviceAway:
      "{{service}} est coupé pendant la copie de ses données, puis répond aux mêmes adresses depuis {{to}}.",
    restarts: {
      one: "{{services}} l'appelle : ce service s'arrête pendant ce temps, ses visiteurs voient une page qui le dit, et il redémarre à la fin.",
      other:
        "{{services}} l'appellent : ces services s'arrêtent pendant ce temps, leurs visiteurs voient une page qui le dit, et ils redémarrent à la fin.",
    },
    restart: "{{service}} (sur {{server}})",
    sameAddress: "Les autres services de {{project}} continuent d'appeler {{service}} à la même adresse.",
    back: "Si une étape échoue, tout repart sur {{from}} comme avant.",
    kept: "Les volumes d'origine restent sur {{from}}. Vous pourrez les supprimer dans Supervision, sur l'interface web, une fois sûr de ne plus en avoir besoin.",
  },
  notice: {
    title: "{{project}} part vers {{to}}",
    description:
      "Rien ne peut y être changé avant la fin. Si une étape échoue, tout repart sur {{from}} comme avant.",
    serviceDescription:
      "Rien ne peut être changé dans {{project}} avant la fin. Si une étape échoue, il repart sur {{from}} comme avant.",
    follow: "Suivre le déplacement",
  },
  blocker: {
    busy: "Quelque chose est en cours dans ce projet ({{action}}). Attendez la fin.",
    compose: "{{service}} est une pile Compose. Une pile ne se déplace pas.",
    box: "{{service}} est une box. Une box ne se déplace pas.",
    studio: "{{service}} appartient à une app du Studio, qui ne travaille que sur ce serveur.",
    reaches_server: "{{service}} a accès à un dossier de son serveur, ou des droits sur lui.",
    unsettled: "{{service}} doit être en marche ou arrêté. Son état : {{status}}.",
    database_stopped: "{{service}} est arrêtée, donc ses données ne peuvent pas être lues. Démarrez-la.",
    restore_unresolved:
      "Une restauration de {{service}} ne s'est pas terminée proprement, et l'état de ses données est inconnu. Réglez-la, parmi ses sauvegardes.",
    undo_unfinished:
      "Le retour avant le dernier déploiement vérifié de {{undoing}} n'est pas allé au bout. Relancez-le, parmi ses déploiements dans l'interface web, pour le finir.",
    volume_entry:
      "Le volume {{volume}} de {{service}} contient un lien ou un fichier spécial qui ne se copie pas : {{path}}.",
    name_taken: "L'autre serveur a déjà un service {{service}} dans ce projet.",
    address_taken: "L'autre serveur répond déjà sur {{address}}.",
    port_taken: "Le port {{port}} de l'autre serveur est déjà pris.",
    volume_kept:
      "L'autre serveur garde encore un volume {{volume}} d'un ancien {{service}}. Supprimez-le là-bas, dans Supervision, sur l'interface web.",
    disk: "L'autre serveur n'a pas assez de place : il faut {{needed}}, et il lui reste {{free}}.",
    disk_here:
      "Le serveur que le projet quitte n'a pas assez de place pour exporter ses bases de données : il faut {{needed}}, et il lui reste {{free}}.",
    github:
      "{{service}} vient de GitHub, et l'autre serveur n'y a pas accès. Donnez-lui cet accès dans Réglages, Nœuds.",
    relay:
      "Ce serveur ne peut pas passer les visiteurs à {{node}} : son proxy ne répond ni sur le port 443, ni par la liaison du panneau. Vérifiez qu'il tourne là-bas.",
    private_network:
      "Ce qui part et ce qui reste s'appellent. Gardez-les reliés d'un serveur à l'autre, ou déplacez-les ensemble.",
  },
  warning: {
    starts_empty: "{{service}} démarre vide : les données de ce type de base ne s'exportent pas.",
    database_down:
      "{{service}} n'est pas démarrée : elle l'est le temps de lire ses données, hors de portée de tout, et arrive arrêtée.",
    rebuilt: "{{service}} est reconstruit là-bas, à partir du même code.",
    processor:
      "Le processeur change, de {{oldProcessor}} à {{newProcessor}}. Ce qui est construit à partir du code est reconstruit pour le nouveau.",
    emulated:
      "L'image de {{service}} n'existe que pour {{oldProcessor}}. Le déplacement installe un émulateur sur l'autre serveur : le service tournera, plus lentement.",
    processor_unknown:
      "Impossible de savoir si l'image de {{service}} existe pour {{newProcessor}}. Si ce n'est pas le cas, le déplacement installe un émulateur sur l'autre serveur : le service tournera, plus lentement.",
    port: "Le port {{port}} s'ouvrira sur l'autre serveur, et plus sur celui-ci.",
    pending_changes: "{{service}} a des réglages enregistrés mais pas encore déployés. Ils s'appliqueront.",
    web_tools: "Les outils web de {{service}} ne suivent pas. Rouvrez-les ensuite.",
    backup_destination:
      "Les sauvegardes de {{service}} vers {{destination}} s'arrêtent : l'autre serveur n'a pas cette destination.",
    proxy_settings: "{{host}} utilise des réglages du proxy de ce serveur. L'autre doit les connaître aussi.",
    imported_certificate:
      "Le certificat importé pour {{host}} reste sur le serveur quitté. Importez-le aussi sur l'autre avant que ce nom y mène.",
    name_returns:
      "Les visiteurs de {{address}} vont droit à {{server}}. Ils repassent par le serveur du panneau avant tout arrêt : une dizaine de minutes en plus, site en ligne.",
    name_leads_away:
      "{{address}} mène directement à {{server}}. Faites pointer ce nom vers le nouveau serveur.",
    relay_link:
      "Le port 443 de {{node}} ne répond pas à ce serveur : les visiteurs passeront par la liaison du panneau. Les pages mettent un peu plus de temps, et quelques secondes de plus quand le panneau redémarre. Une fois ce port ouvert, les visiteurs y vont directement.",
    purpose:
      "Les deux serveurs n'ont pas le même rôle : ce ne sont pas les mêmes personnes qui voient les sites.",
    private_network:
      "Le réseau privé de ce projet s'allume. Le port UDP {{toPort}} de {{to}}, ou {{fromPort}} de {{from}}, doit être ouvert à l'autre serveur. Le déplacement le vérifie avant d'arrêter quoi que ce soit.",
    apart:
      "{{service}} et {{other}} seront sur deux serveurs : chaque requête entre eux prend plus de temps, et une page peut en faire des centaines.",
    apartBy:
      "{{service}} et {{other}} seront sur deux serveurs : chaque requête entre eux prend environ {{milliseconds}} ms de plus, et une page peut en faire des centaines.",
    reference:
      "Le panneau donne à {{service}} le mot de passe de {{database}}. Une fois sur deux serveurs, il garde celui d'aujourd'hui : si vous le changez, écrivez le nouveau dans son environnement.",
    not_restarted:
      "{{service}} utilise ce qui part et n'est pas redémarré. Redémarrez-le s'il ne le retrouve pas tout seul.",
    not_asked: "{{server}} ne peut pas dire si quelque chose là-bas utilise ce qui part.",
  },
};
