ALTER TABLE nodes ADD COLUMN place text;
--> statement-breakpoint
ALTER TABLE nodes ADD COLUMN closed integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE nodes ADD COLUMN relay_certificate text;
--> statement-breakpoint
ALTER TABLE node_services ADD COLUMN routes text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
CREATE TABLE site_relays (
	host text NOT NULL,
	path text NOT NULL,
	wildcard integer DEFAULT 0 NOT NULL,
	https integer DEFAULT 1 NOT NULL,
	service_id text NOT NULL,
	certificate_resolver text,
	moved integer DEFAULT 0 NOT NULL,
	direct integer DEFAULT 0 NOT NULL,
	created_at integer NOT NULL,
	PRIMARY KEY(host, path, wildcard)
);
--> statement-breakpoint
CREATE INDEX site_relays_service_idx ON site_relays (service_id);
--> statement-breakpoint
CREATE TABLE project_moves (
	id text PRIMARY KEY NOT NULL,
	project_name text NOT NULL,
	from_node text,
	to_node text,
	services text DEFAULT '[]' NOT NULL,
	step text NOT NULL,
	action_id text,
	created_at integer NOT NULL,
	updated_at integer NOT NULL,
	finished_at integer
);
--> statement-breakpoint
CREATE INDEX project_moves_open_idx ON project_moves (finished_at);
