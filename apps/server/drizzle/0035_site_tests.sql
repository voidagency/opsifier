CREATE TABLE `site_test_settings` (
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`settings` text NOT NULL,
	PRIMARY KEY(`project_name`, `service_name`),
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `test_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`action_id` text,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`counts` text NOT NULL,
	`warnings` integer DEFAULT 0 NOT NULL,
	`address` text NOT NULL,
	`folder` text,
	`sent` integer DEFAULT false NOT NULL,
	`playwright` text NOT NULL,
	`report_bytes` integer,
	`simulated` integer DEFAULT false NOT NULL,
	`findings` text NOT NULL,
	`started_at` integer NOT NULL,
	`duration_ms` integer NOT NULL,
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `test_runs_service_idx` ON `test_runs` (`project_name`,`service_name`,`started_at`);