CREATE TABLE nodes (
 id text PRIMARY KEY NOT NULL,
 name text NOT NULL,
 address text,
 port integer,
 candidates text DEFAULT '[]' NOT NULL,
 host_keys text DEFAULT '[]' NOT NULL,
 join_id text,
 sealed_join text,
 join_expires_at integer,
 join_used_at integer,
 join_server text,
 blocked text,
 version text,
 update_to text,
 update_action text,
 update_started_at integer,
 update_error text,
 system text,
 actions_seq integer DEFAULT 0 NOT NULL,
 github_login text,
 last_seen_at integer,
 created_at integer NOT NULL,
 updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX nodes_name_unique ON nodes (name);
--> statement-breakpoint
CREATE UNIQUE INDEX nodes_join_unique ON nodes (join_id);
--> statement-breakpoint
CREATE TABLE node_services (
 project_name text NOT NULL REFERENCES projects(name) ON DELETE CASCADE,
 name text NOT NULL,
 node_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
 service_id text,
 summary text,
 deploy_token_hash text,
 webhook_id text,
 reaches_server integer DEFAULT 0 NOT NULL,
 reserved_at integer,
 updated_at integer NOT NULL,
 PRIMARY KEY (project_name, name)
);
--> statement-breakpoint
CREATE INDEX node_services_node_idx ON node_services (node_id);
--> statement-breakpoint
CREATE INDEX node_services_token_idx ON node_services (deploy_token_hash);
--> statement-breakpoint
CREATE INDEX node_services_webhook_idx ON node_services (webhook_id);
--> statement-breakpoint
CREATE TABLE node_projects (
 node_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
 project_name text NOT NULL REFERENCES projects(name) ON DELETE CASCADE,
 open integer DEFAULT 1 NOT NULL,
 created_at integer NOT NULL,
 PRIMARY KEY (node_id, project_name)
);
--> statement-breakpoint
CREATE TABLE node_destinations (
 node_id text NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
 provider_id text NOT NULL REFERENCES storage_providers(id) ON DELETE CASCADE,
 PRIMARY KEY (node_id, provider_id)
);
--> statement-breakpoint
ALTER TABLE actions ADD COLUMN node text;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN issued_revoked_at integer;
