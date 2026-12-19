CREATE TABLE `branch_inventories` (
	`source_id` text NOT NULL,
	`commit_sha` text NOT NULL,
	`checked_at` integer NOT NULL,
	`inventory` text NOT NULL,
	PRIMARY KEY(`commit_sha`, `source_id`),
	FOREIGN KEY (`source_id`) REFERENCES `tracked_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `branch_inventory_expiry` ON `branch_inventories` (`checked_at`);--> statement-breakpoint
CREATE INDEX `branch_inventory_source` ON `branch_inventories` (`source_id`);--> statement-breakpoint
INSERT INTO branch_inventories (source_id, commit_sha, checked_at, inventory)
SELECT id, commit_sha, checked_at, inventory FROM tracked_sources
WHERE commit_sha IS NOT NULL AND checked_at IS NOT NULL;
