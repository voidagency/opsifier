CREATE TABLE `__new_retained_volumes` (
	`name` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`kind` text NOT NULL,
	`retained_at` integer NOT NULL,
	CONSTRAINT "retained_volumes_kind_check" CHECK("kind" IN ('app', 'database', 'compose', 'registry'))
);
--> statement-breakpoint
INSERT INTO `__new_retained_volumes`("name", "project_name", "service_name", "kind", "retained_at") SELECT "name", "project_name", "service_name", "kind", "retained_at" FROM `retained_volumes`;--> statement-breakpoint
DROP TABLE `retained_volumes`;--> statement-breakpoint
ALTER TABLE `__new_retained_volumes` RENAME TO `retained_volumes`;--> statement-breakpoint
CREATE INDEX `retained_volumes_service_idx` ON `retained_volumes` (`project_name`,`service_name`);
