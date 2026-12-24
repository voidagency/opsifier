CREATE TABLE `file_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`settings` text NOT NULL,
	`public_key` text NOT NULL,
	`sealed_private_key` text NOT NULL,
	`last_comparison` text,
	`last_copy` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `file_sources_service_idx` ON `file_sources` (`project_name`,`service_name`,`created_at`);
