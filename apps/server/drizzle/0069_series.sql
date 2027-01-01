CREATE TABLE `series` (
	`id` text PRIMARY KEY NOT NULL,
	`recipe` text NOT NULL,
	`state` text NOT NULL,
	`asked_by` text NOT NULL,
	`action_id` text,
	`created_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE TABLE `series_rows` (
	`series_id` text NOT NULL,
	`position` integer NOT NULL,
	`project_name` text NOT NULL,
	`state` text NOT NULL,
	`doing` text,
	`copy_name` text,
	`copy_since` integer,
	`copy_until` integer,
	`before` text,
	`after` text,
	`error` text,
	`started_at` integer,
	`finished_at` integer,
	PRIMARY KEY(`series_id`, `position`),
	FOREIGN KEY (`series_id`) REFERENCES `series`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `actions` ADD `ephemeral` integer DEFAULT 0 NOT NULL;
