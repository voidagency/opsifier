import { z } from "zod";
import { nodeChoice } from "./panel-nodes";

export const moveActionType = "project.move";

/** The steps of a move, as its Action reports them. */
export const movePhases = [
  "move-check",
  /** The names that led straight to the server it leaves lead to the panel's again. */
  "move-names",
  "move-prepare",
  "move-stop",
  "move-copy",
  "move-start",
  /** What stays and calls what moved starts again, now that it finds it where it went. */
  "move-join",
  "move-clear",
  "move-undo",
] as const;

/** What a move can be refused for. Each is put right first, and then the move is asked for again. */
export const moveBlockerCode = z.enum([
  /** Something is under way on the project. */
  "busy",
  /** A Compose stack, a box or an app of the Studio, which only work where they were made. */
  "compose",
  "box",
  "studio",
  /** It was given a path of its server, or rights over it. */
  "reaches_server",
  /** It is failing, starting, or nobody can say what it runs. */
  "unsettled",
  /** Said by 0.55.0 and before: one that is down is started for its export since. */
  "database_stopped",
  /** Data that a restore, or the way back of a deployment, left half way: only this server can finish it. */
  "restore_unresolved",
  "undo_unfinished",
  /** A link or a device in a volume, which no copy can hold. */
  "volume_entry",
  /** On the other server: the name, the address, the port or the volume is taken. */
  "name_taken",
  "address_taken",
  "port_taken",
  "volume_kept",
  "disk",
  /** The server it leaves has no room for the exports of its databases. */
  "disk_here",
  /** The other server has no access to the repository's host. */
  "github",
  /** The panel's server can't pass visitors on to the other one, not even through its own link. */
  "relay",
  /** What moves and what stays call each other, and the private network was asked to stay off. */
  "private_network",
]);
export type MoveBlockerCode = z.infer<typeof moveBlockerCode>;

/** What changes with a move, for whoever is about to ask for it. */
export const moveWarningCode = z.enum([
  /** Its engine has no export: what it holds stays behind. */
  "starts_empty",
  /** A database that is down, which runs for as long as its data is read, and arrives as it is. */
  "database_down",
  /** Built again there, from the commit that runs. */
  "rebuilt",
  /** The two servers have different processors. What is built from code is built for the new one. */
  "processor",
  /** Its image is only made for the processor of the server it leaves, so it runs through an emulator there. */
  "emulated",
  /** Nobody could say which processors its image is made for. */
  "processor_unknown",
  /** A port open on one server is open on the other from then on. */
  "port",
  /** Saved changes that were never deployed are in force once it runs there. */
  "pending_changes",
  "web_tools",
  "backup_destination",
  /** A domain names a middleware or a certificate resolver, which the other server's proxy has to know. */
  "proxy_settings",
  /** A certificate somebody brought stays with the server the project leaves. */
  "imported_certificate",
  /** A name that leads straight to the server the project leaves. */
  "name_leads_away",
  /** The same for a name the panel sent there itself, and brings back before anything stops. */
  "name_returns",
  /** Port 443 of the other server doesn't answer the panel's: visitors go through the panel's own link. */
  "relay_link",
  /** The two servers were given different purposes, so different people get in. */
  "purpose",
  /** The move turns the private network of the project on. */
  "private_network",
  /** A service and one it calls are on two servers from then on: each call takes the time to get there. */
  "apart",
  /** A service takes the password of a database from the panel, and keeps today's once they are apart. */
  "reference",
  /** A stack, a box or a database that uses what moves, and which the move doesn't start again. */
  "not_restarted",
  /** A server that can't be asked whether what it runs uses what moves. */
  "not_asked",
]);
export type MoveWarningCode = z.infer<typeof moveWarningCode>;

const about = {
  /** The service it is about. Null when it is the project, or a server. */
  service: z.string().nullable(),
  /** In English. The code and these values are what an interface words itself from. */
  message: z.string(),
  params: z.record(z.string(), z.string()).default({}),
};
export const moveBlocker = z.object({ code: moveBlockerCode, ...about });
export type MoveBlocker = z.infer<typeof moveBlocker>;
export const moveWarning = z.object({ code: moveWarningCode, ...about });
export type MoveWarning = z.infer<typeof moveWarning>;

/** A server by the name of its node, or `main` for the panel's own. */
const server = z.string().min(1, "Required").max(32);

const asked = {
  /**
   * The server whose services move. Can be left out for a project that is on one server only, and for a
   * service, which is on one anyway.
   */
  from: nodeChoice,
  to: server,
  /** The one service that moves. Without it, everything the project has on the server it leaves does. */
  service: z.string().min(1).max(63).optional(),
};

/** GET /api/v1/projects/{project}/move */
export const projectMoveQuery = z.object({
  ...asked,
  /** See {@link moveProjectRequest}. */
  privateNetwork: z.enum(["true", "false"]).optional(),
});
export type ProjectMoveQuery = z.input<typeof projectMoveQuery>;

export const serviceMovePlan = z.object({
  name: z.string(),
  type: z.string(),
  /** Whether it runs, and so has to run again on the other server. */
  running: z.boolean(),
  /** What its volumes hold. For a running database, its data as the engine counts it. */
  volumeBytes: z.number().int().nonnegative(),
});
export type ServiceMovePlan = z.infer<typeof serviceMovePlan>;

/** What moving a project, or one of its services, would do. Asking changes nothing. */
export const projectMovePlan = z.object({
  from: server,
  to: server,
  /** The one service that was asked for. Null when it is everything the project has there. */
  service: z.string().nullable(),
  /** What goes. */
  services: z.array(serviceMovePlan),
  /** Apps that stay and call what goes. They stop for as long as it is on its way, and start again after. */
  restarts: z.array(z.object({ service: z.string(), server })),
  /** Without it, services on two servers can't call each other by name. */
  privateNetwork: z.object({
    /** Whether the project has it already. */
    enabled: z.boolean(),
    /** Whether something that goes and something that stays call each other. */
    needed: z.boolean(),
    /** Whether this move turns it on. */
    turnsOn: z.boolean(),
  }),
  volumeBytes: z.number().int().nonnegative(),
  /** What the disk of the other server still takes. */
  freeBytes: z.number().int().nonnegative().nullable(),
  blockers: z.array(moveBlocker),
  warnings: z.array(moveWarning),
});
export type ProjectMovePlan = z.infer<typeof projectMovePlan>;

/** POST /api/v1/projects/{project}/move */
export const moveProjectRequest = z.object({
  ...asked,
  /**
   * Turns the private network of the project on when a service leaves others behind, so that they go on
   * calling each other by the same names. One that is on stays on either way.
   */
  privateNetwork: z.boolean().default(true),
  /**
   * The name of the project, or of the service when only one moves, typed again: its sites are away for as
   * long as their data is copied.
   */
  confirm: z.string().min(1, "Required"),
});
export type MoveProjectRequest = z.input<typeof moveProjectRequest>;
export type MoveProjectFields = z.output<typeof moveProjectRequest>;
