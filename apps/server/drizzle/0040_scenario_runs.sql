CREATE TABLE `scenario_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`request_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `scenario_request` ON `scenario_runs` (`project_name`,`request_key`);--> statement-breakpoint
CREATE INDEX `scenario_retention` ON `scenario_runs` (`finished_at`);