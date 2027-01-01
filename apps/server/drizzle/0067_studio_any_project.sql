ALTER TABLE `studio_apps` ADD `git_host` text DEFAULT 'github.com' NOT NULL;
--> statement-breakpoint
ALTER TABLE `studio_apps` ADD `pushes_to` text;
--> statement-breakpoint
ALTER TABLE `studio_apps` ADD `made_from` text;
--> statement-breakpoint
ALTER TABLE `studio_apps` ADD `setup` text;
--> statement-breakpoint
ALTER TABLE `studio_apps` ADD `site` text;
