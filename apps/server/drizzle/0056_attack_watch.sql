CREATE TABLE `attack_alerts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`at` integer NOT NULL,
	`rule` text NOT NULL,
	`address` text NOT NULL,
	`country` text,
	`network` text,
	`sites` text NOT NULL,
	`paths` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `attack_alerts_number_unique` ON `attack_alerts` (`number`,`at`);--> statement-breakpoint
CREATE INDEX `attack_alerts_at_idx` ON `attack_alerts` (`at`);
