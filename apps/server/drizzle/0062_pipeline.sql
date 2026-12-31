ALTER TABLE `api_tokens` ADD `pipeline` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `retained_volumes` ADD `people_only` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `scenario_runs` ADD `asked_by` text;
--> statement-breakpoint
CREATE TABLE `service_environments` (
	`service_id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`environment` text NOT NULL,
	`changed_by` text,
	`changed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `pipeline_projects` (
	`project_name` text PRIMARY KEY NOT NULL,
	`is_on` integer NOT NULL,
	`stop` text,
	`changed_by` text,
	`changed_at` integer NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `pipeline_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_id` text NOT NULL,
	`service_name` text NOT NULL,
	`kind` text NOT NULL,
	`token_id` text NOT NULL,
	`token_name` text NOT NULL,
	`node_id` text,
	`action_id` text,
	`outcome` text,
	`asked_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pipeline_requests_project_idx` ON `pipeline_requests` (`project_name`,`outcome`);
--> statement-breakpoint
CREATE INDEX `pipeline_requests_action_idx` ON `pipeline_requests` (`action_id`);
