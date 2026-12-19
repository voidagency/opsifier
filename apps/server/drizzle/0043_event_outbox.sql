CREATE TABLE `dependency_evidence` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`report` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `dependency_retention` ON `dependency_evidence` (`created_at`);--> statement-breakpoint
-- Keep the last observation from before the archive existed, at its original age.
INSERT INTO dependency_evidence (id, project_name, service_name, report, created_at)
SELECT json_extract(report, '$.actionId'), project_name, service_name, report,
       CAST(round(unixepoch(json_extract(report, '$.checkedAt'), 'subsec') * 1000) AS INTEGER)
FROM box_dependency_reports
WHERE json_valid(report)
  AND json_type(report, '$.actionId') = 'text'
  AND length(json_extract(report, '$.actionId')) > 0
  AND json_type(report, '$.projects') = 'array'
  AND unixepoch(json_extract(report, '$.checkedAt'), 'subsec') IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `event_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`subscription_id` text NOT NULL,
	`event_id` text NOT NULL,
	`event` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next` integer,
	`sent_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`subscription_id`) REFERENCES `event_subscriptions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `events_due` ON `event_outbox` (`next`);--> statement-breakpoint
CREATE UNIQUE INDEX `events_once` ON `event_outbox` (`subscription_id`,`event_id`);--> statement-breakpoint
CREATE TABLE `event_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`spec` text NOT NULL,
	`sealed` text NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade
);
