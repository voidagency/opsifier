CREATE TABLE private_addresses (
	number integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	owner text NOT NULL,
	node text
);
--> statement-breakpoint
CREATE UNIQUE INDEX private_addresses_owner_unique ON private_addresses (owner);
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN private_network integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE nodes ADD COLUMN network_key text;
--> statement-breakpoint
ALTER TABLE nodes ADD COLUMN network_port integer;
--> statement-breakpoint
ALTER TABLE node_services ADD COLUMN endpoint text;
