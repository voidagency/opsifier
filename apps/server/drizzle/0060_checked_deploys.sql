CREATE TABLE `checked_deploy_settings` (
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`settings` text NOT NULL,
	PRIMARY KEY(`project_name`, `service_name`),
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `checked_deploys` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`status` text NOT NULL,
	`record` text NOT NULL,
	`actor_email` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `checked_deploys_service_idx` ON `checked_deploys` (`project_name`,`service_name`,`started_at`);
