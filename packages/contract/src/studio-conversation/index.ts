/**
 * How a Studio conversation reads, and how a message carries what the person joined to it. Kept apart
 * from the schemas, for the web app and the phone app to say and read the same thing: a message sent
 * from one is read on the other.
 */
export * from "./blocks";
export * from "./chat";
