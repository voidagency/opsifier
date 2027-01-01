CREATE TABLE `outside_sites` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`host` text NOT NULL,
	`project_name` text,
	`reference` text,
	`witness` text NOT NULL,
	`expectations` text NOT NULL,
	`schedule` text,
	`notify` integer NOT NULL,
	`next_at` integer,
	`told` text NOT NULL,
	`changed_by` text,
	`changed_at` integer NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outside_sites_name_idx` ON `outside_sites` (`name`);
--> statement-breakpoint
CREATE INDEX `outside_sites_next_idx` ON `outside_sites` (`next_at`);
--> statement-breakpoint
CREATE TABLE `outside_readings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`site_id` text NOT NULL,
	`at` integer NOT NULL,
	`until` integer NOT NULL,
	`times` integer NOT NULL,
	`trigger` text NOT NULL,
	`asked_by` text,
	`verdict` text NOT NULL,
	`findings` text NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `outside_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `outside_readings_site_idx` ON `outside_readings` (`site_id`,`id`);
