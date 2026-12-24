CREATE TABLE `dns_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`access_key_id` text NOT NULL,
	`sealed_secret` text NOT NULL,
	`zone_ids` text NOT NULL,
	`zones` text NOT NULL,
	`last_check_at` integer,
	`last_check_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `dns_accounts_name_unique` ON `dns_accounts` (`name`);
--> statement-breakpoint
CREATE TABLE `dns_changes` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`account_id` text,
	`zone_id` text NOT NULL,
	`zone_name` text NOT NULL,
	`name` text NOT NULL,
	`affected` text NOT NULL,
	`before` text NOT NULL,
	`after` text NOT NULL,
	`led_to` text NOT NULL,
	`leads_to` text NOT NULL,
	`addresses_before` text,
	`addresses` text,
	`settled_at` integer NOT NULL,
	`action_id` text,
	`actor_email` text,
	`created_at` integer NOT NULL,
	`applied_at` integer,
	`undone_at` integer,
	FOREIGN KEY (`account_id`) REFERENCES `dns_accounts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `dns_changes_id_unique` ON `dns_changes` (`id`);
--> statement-breakpoint
CREATE INDEX `dns_changes_name_idx` ON `dns_changes` (`name`);
