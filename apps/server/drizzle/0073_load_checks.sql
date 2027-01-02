CREATE TABLE `load_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`status` text NOT NULL,
	`copies_before` integer NOT NULL,
	`asked` text NOT NULL,
	`found` text NOT NULL,
	`simulated` integer DEFAULT false NOT NULL,
	`started_at` integer NOT NULL,
	`duration_ms` integer NOT NULL,
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `load_checks_service_idx` ON `load_checks` (`project_name`,`service_name`,`started_at`);
