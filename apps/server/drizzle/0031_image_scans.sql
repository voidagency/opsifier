CREATE TABLE `image_scans` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`action_id` text,
	`image_id` text NOT NULL,
	`image` text NOT NULL,
	`scanner_version` text NOT NULL,
	`database_updated_at` integer,
	`os` text,
	`java_skipped` integer DEFAULT false NOT NULL,
	`simulated` integer DEFAULT false NOT NULL,
	`summary` text NOT NULL,
	`findings` text NOT NULL,
	`omitted` integer DEFAULT 0 NOT NULL,
	`scanned_at` integer NOT NULL,
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `image_scans_service_idx` ON `image_scans` (`project_name`,`service_name`,`scanned_at`);