CREATE TABLE `publication_grants` (
	`source_id` text PRIMARY KEY NOT NULL,
	`spec` text NOT NULL,
	`sealed` text NOT NULL,
	`nonce` text NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `tracked_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `publication_pulls` (
	`project_name` text NOT NULL,
	`advisory` text NOT NULL,
	`record` text NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `publication_per_advisory` ON `publication_pulls` (`project_name`,`advisory`);