/**
 * The network of this server's own that leads to the others. Project names hold no underscore, so it can
 * never be taken for the network of one.
 */
export const LOCAL_NETWORK = "opsifier_private";
export const LOCAL_SUBNET = "10.212.0.0/20";
/** Where Docker takes addresses from by itself. The gateway's is outside, so nothing ever gets it first. */
export const LOCAL_RANGE = "10.212.8.0/21";
export const GATEWAY_ADDRESS = "10.212.0.2";

/** What servers and services have as addresses among each other, wherever they are. */
export const SHARED_SUBNET = "10.213.0.0/16";
/** How many there are to give, from 1 on. */
export const LAST_NUMBER = 0xfffe;

/** The address that goes with a number of the panel's. */
export const privateAddress = (number: number): string => `10.213.${number >> 8}.${number & 0xff}`;

export const GATEWAY_CONTAINER = "opsifier-private-gateway";
export const standInContainer = (serviceId: string): string => `opsifier-private-${serviceId}`;

/** On a stand-in: the service it stands for, by its id. */
export const STAND_IN_LABEL = "opsifier.private.service";
/** What either was made from, so that one that has to change is told from one that can stay. */
export const MADE_FROM_LABEL = "opsifier.private.made-from";
/** What it runs. As long as that is the same, a new version of Opsifier leaves it as it is. */
export const PROGRAMS_LABEL = "opsifier.private.programs";
export const GATEWAY_ROLE = "private-gateway";
export const STAND_IN_ROLE = "private-stand-in";
/** Marks what the panel runs of its own, like the proxy: nobody made it as a service. */
export const OWN_LABELS = { "opsifier.managed": "true" };
