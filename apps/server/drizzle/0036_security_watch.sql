CREATE TABLE `security_exceptions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`source` text NOT NULL,
	`key` text NOT NULL,
	`advisory` text NOT NULL,
	`package_name` text NOT NULL,
	`installed_version` text NOT NULL,
	`location` text NOT NULL,
	`kind` text NOT NULL,
	`reason` text NOT NULL,
	`author` text,
	`created_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`ended_at` integer,
	`announced_at` integer,
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `security_exceptions_key_idx` ON `security_exceptions` (`project_name`,`service_name`,`key`);--> statement-breakpoint
CREATE TABLE `security_findings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`source` text NOT NULL,
	`key` text NOT NULL,
	`advisory` text NOT NULL,
	`package_name` text NOT NULL,
	`installed_version` text NOT NULL,
	`location` text NOT NULL,
	`severity` text NOT NULL,
	`fixed_version` text,
	`title` text,
	`url` text,
	`first_seq` integer NOT NULL,
	`first_seen_at` integer NOT NULL,
	`gone_seq` integer,
	`gone_at` integer,
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `security_findings_open_idx` ON `security_findings` (`project_name`,`service_name`,`source`,`gone_seq`);--> statement-breakpoint
CREATE INDEX `security_findings_key_idx` ON `security_findings` (`project_name`,`service_name`,`key`);--> statement-breakpoint
CREATE TABLE `security_results` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`source` text NOT NULL,
	`seq` integer NOT NULL,
	`survey_id` text,
	`action_id` text,
	`image_id` text,
	`database_updated_at` integer,
	`counts` text NOT NULL,
	`total` integer NOT NULL,
	`new_count` integer NOT NULL,
	`fixed_count` integer NOT NULL,
	`unchanged_count` integer NOT NULL,
	`partial` integer DEFAULT false NOT NULL,
	`fingerprint` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `security_results_seq_unique` ON `security_results` (`project_name`,`service_name`,`source`,`seq`);--> statement-breakpoint
CREATE INDEX `security_results_action_idx` ON `security_results` (`action_id`);--> statement-breakpoint
CREATE INDEX `security_results_survey_idx` ON `security_results` (`survey_id`);--> statement-breakpoint
CREATE INDEX `security_results_created_idx` ON `security_results` (`created_at`);--> statement-breakpoint
CREATE TABLE `security_surveys` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`trigger` text NOT NULL,
	`status` text NOT NULL,
	`action_id` text,
	`reason` text,
	`window_day` text,
	`counts` text NOT NULL,
	`new_count` integer DEFAULT 0 NOT NULL,
	`fixed_count` integer DEFAULT 0 NOT NULL,
	`targets` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `security_surveys_project_idx` ON `security_surveys` (`project_name`,`started_at`);--> statement-breakpoint
CREATE TABLE `security_watch_projects` (
	`project_name` text PRIMARY KEY NOT NULL,
	`watched` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
