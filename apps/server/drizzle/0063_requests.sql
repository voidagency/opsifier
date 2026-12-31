CREATE TABLE `request_keys` (
	`project_name` text NOT NULL,
	`key` text NOT NULL,
	`print` text NOT NULL,
	`kind` text NOT NULL,
	`subject` text NOT NULL,
	`asked_at` integer NOT NULL,
	PRIMARY KEY(`project_name`, `key`),
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `request_keys_subject_idx` ON `request_keys` (`subject`);
--> statement-breakpoint
ALTER TABLE `image_builds` ADD `pipeline` integer DEFAULT false NOT NULL;
