ALTER TABLE `projects` ADD `closed_network` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `projects` ADD `sandbox` text;
--> statement-breakpoint
ALTER TABLE `api_tokens` ADD `sandbox_models` text;
--> statement-breakpoint
CREATE TABLE `sandbox_models` (
	`project_name` text PRIMARY KEY NOT NULL,
	`memory_mb` integer NOT NULL,
	`cpus` real NOT NULL,
	`changed_by` text,
	`changed_at` integer NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sandboxes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`model` text NOT NULL,
	`token_id` text,
	`made_by` text NOT NULL,
	`request_key` text,
	`action_id` text,
	`error` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sandboxes_request_idx` ON `sandboxes` (`token_id`,`request_key`);
