ALTER TABLE `sessions` ADD `kind` text DEFAULT 'browser' NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `client` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `last_used_at` integer;--> statement-breakpoint
UPDATE `sessions` SET `kind` = 'command-line', `client` = substr(`user_agent`, length('opsifier command line on ') + 1) WHERE `user_agent` LIKE 'opsifier command line on %';
