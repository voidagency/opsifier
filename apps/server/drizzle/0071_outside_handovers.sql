CREATE TABLE `outside_handovers` (
	`id` text PRIMARY KEY NOT NULL,
	`site_id` text NOT NULL,
	`version` text NOT NULL,
	`brings` text NOT NULL,
	`reference` text,
	`steps` text NOT NULL,
	`checks` text NOT NULL,
	`back` text NOT NULL,
	`proofs` text NOT NULL,
	`signs` text NOT NULL,
	`handed_at` integer,
	`handed_by` text,
	`seen` text,
	`installed_at` integer,
	`changed_by` text NOT NULL,
	`changed_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `outside_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `outside_handovers_site_idx` ON `outside_handovers` (`site_id`,`handed_at`);
