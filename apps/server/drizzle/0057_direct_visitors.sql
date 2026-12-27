ALTER TABLE `nodes` ADD `direct_visitors` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE `direct_names` (
	`name` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`choice` text,
	`change_id` text,
	`problem` text,
	`tried_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `direct_names_node_idx` ON `direct_names` (`node_id`);--> statement-breakpoint
CREATE TABLE `handed_certificates` (
	`id` text PRIMARY KEY NOT NULL,
	`chain` text NOT NULL,
	`sealed_key` text NOT NULL,
	`names` text NOT NULL,
	`not_before` integer NOT NULL,
	`not_after` integer NOT NULL,
	`taken_at` integer NOT NULL,
	`asked_at` integer
);
