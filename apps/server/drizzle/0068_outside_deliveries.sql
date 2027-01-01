CREATE TABLE `outside_programs` (
	`site_id` text PRIMARY KEY NOT NULL,
	`steps` text NOT NULL,
	`versions` text NOT NULL,
	`step_minutes` integer NOT NULL,
	`settle_minutes` integer NOT NULL,
	`text` text NOT NULL,
	`digest` text NOT NULL,
	`key_hash` text,
	`key_made_at` integer,
	`key_made_by` text,
	`seen_at` integer,
	`seen_digest` text,
	`seen_twice_at` integer,
	`version` text,
	`version_at` integer,
	`changed_by` text NOT NULL,
	`changed_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `outside_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outside_programs_key_idx` ON `outside_programs` (`key_hash`);
--> statement-breakpoint
CREATE TABLE `outside_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`kind` text NOT NULL,
	`version` text NOT NULL,
	`previous` text,
	`saved` text,
	`status` text NOT NULL,
	`reason` text,
	`trouble` text,
	`params` text NOT NULL,
	`held` text NOT NULL,
	`worse` text NOT NULL,
	`already` text NOT NULL,
	`steps` text NOT NULL,
	`note` text,
	`asked_by` text NOT NULL,
	`at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`site_id`) REFERENCES `outside_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `outside_deliveries_site_idx` ON `outside_deliveries` (`site_id`,`at`);
