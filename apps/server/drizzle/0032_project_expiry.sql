ALTER TABLE `projects` ADD `expires_at` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `expiry_deletes_volumes` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `expiry_warned_at` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `expiry_started_at` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `expiry_blocked` text;