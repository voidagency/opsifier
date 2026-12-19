CREATE TABLE `project_manifests` (
	`source_id` text PRIMARY KEY NOT NULL,
	`validated` text NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `tracked_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `project_profiles` (
	`project_name` text PRIMARY KEY NOT NULL,
	`profile` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
