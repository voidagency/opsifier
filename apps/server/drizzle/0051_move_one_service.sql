ALTER TABLE project_moves ADD COLUMN service text;
--> statement-breakpoint
ALTER TABLE project_moves ADD COLUMN users text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE project_moves ADD COLUMN turned_network_on integer DEFAULT 0 NOT NULL;
