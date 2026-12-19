CREATE TABLE `site_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`identity` text NOT NULL,
	`baseline` integer NOT NULL,
	`created_at` integer NOT NULL,
	`report` text NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `checks_history` ON `site_checks` (`project_name`,`identity`,`baseline`,`created_at`);