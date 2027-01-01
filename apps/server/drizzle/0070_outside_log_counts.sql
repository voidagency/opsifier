CREATE TABLE `outside_log_counts` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`params` text NOT NULL,
	`asked` text NOT NULL,
	`note` text,
	`asked_by` text NOT NULL,
	`at` integer NOT NULL,
	`ended_at` integer,
	`numbers` text,
	FOREIGN KEY (`site_id`) REFERENCES `outside_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `outside_log_counts_site_idx` ON `outside_log_counts` (`site_id`,`at`);
