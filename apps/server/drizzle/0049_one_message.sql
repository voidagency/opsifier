CREATE TABLE security_news (
	id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	kind text NOT NULL,
	project_name text NOT NULL,
	place text,
	findings text DEFAULT '[]' NOT NULL,
	reason text,
	window_day text,
	created_at integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE notification_channels ADD COLUMN disk_told text;
--> statement-breakpoint
ALTER TABLE notification_deliveries ADD COLUMN due_at integer;
