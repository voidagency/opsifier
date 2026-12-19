CREATE TABLE `branch_audits` (
	`id` text PRIMARY KEY NOT NULL,
	`source_id` text NOT NULL,
	`checked_at` integer NOT NULL,
	`result` text NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `tracked_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `branch_audits_by_date` ON `branch_audits` (`source_id`,`checked_at`);--> statement-breakpoint
CREATE TABLE `branch_exclusions` (
	`id` text PRIMARY KEY NOT NULL,
	`source_id` text NOT NULL,
	`entry` text NOT NULL,
	`ends_at` integer NOT NULL,
	`announced` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `tracked_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `branch_exclusions_by_source` ON `branch_exclusions` (`source_id`);--> statement-breakpoint
CREATE TABLE `tracked_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`identity` text NOT NULL,
	`spec` text NOT NULL,
	`sealed_token` text,
	`inventory` text NOT NULL,
	`findings` text NOT NULL,
	`commit_sha` text,
	`checked_at` integer,
	`error` text,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tracked_sources_identity` ON `tracked_sources` (`project_name`,`identity`);