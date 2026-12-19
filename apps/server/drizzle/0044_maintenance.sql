CREATE TABLE maintenance_records (
 id text PRIMARY KEY NOT NULL,
 project_name text NOT NULL REFERENCES projects(name) ON DELETE CASCADE,
 kind text NOT NULL,
 data text NOT NULL,
 created_at integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX maintenance_history ON maintenance_records (project_name,kind,created_at);
