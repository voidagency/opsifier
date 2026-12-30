CREATE TABLE `image_destinations` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'external' NOT NULL,
	`address` text NOT NULL,
	`username` text NOT NULL,
	`sealed_password` text NOT NULL,
	`last_check_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `image_destinations_name_unique` ON `image_destinations` (`name`);--> statement-breakpoint
CREATE TABLE `image_builders` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text,
	`is_default` integer DEFAULT false NOT NULL,
	`cpus` real NOT NULL,
	`memory_mb` integer NOT NULL,
	`at_once` integer NOT NULL,
	`cache_gb` integer NOT NULL,
	`mirror_id` text,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mirror_id`) REFERENCES `image_destinations`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `image_builders_one_default` ON `image_builders` (`is_default`) WHERE "image_builders"."is_default" = 1;--> statement-breakpoint
CREATE TABLE `images` (
	`id` text PRIMARY KEY NOT NULL,
	`project_name` text NOT NULL,
	`name` text NOT NULL,
	`source` text NOT NULL,
	`ssh_key` text,
	`dockerfile` text NOT NULL,
	`context` text NOT NULL,
	`stage` text DEFAULT '' NOT NULL,
	`sealed_arguments` text DEFAULT '' NOT NULL,
	`secrets` text DEFAULT '{}' NOT NULL,
	`platform` text NOT NULL,
	`builder_id` text,
	`lost_server` text,
	`targets` text NOT NULL,
	`reads` text DEFAULT '[]' NOT NULL,
	`bases` text DEFAULT '[]' NOT NULL,
	`rules` text DEFAULT '[]' NOT NULL,
	`watch` integer DEFAULT true NOT NULL,
	`signal_id` text,
	`signal` text,
	`known_repository` text,
	`watched_at` integer,
	`repository_problem` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_name`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`builder_id`) REFERENCES `image_builders`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `images_project_name_unique` ON `images` (`project_name`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `images_signal_unique` ON `images` (`signal_id`);--> statement-breakpoint
CREATE TABLE `image_known_refs` (
	`image_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`commit` text NOT NULL,
	`moved_to` text,
	PRIMARY KEY(`image_id`, `kind`, `name`),
	FOREIGN KEY (`image_id`) REFERENCES `images`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `image_builds` (
	`id` text PRIMARY KEY NOT NULL,
	`image_id` text NOT NULL,
	`number` integer NOT NULL,
	`rank` integer NOT NULL,
	`status` text NOT NULL,
	`trigger` text NOT NULL,
	`actor_email` text,
	`origin` text NOT NULL,
	`origin_detail` text,
	`repository` text NOT NULL,
	`ref_kind` text NOT NULL,
	`ref_name` text NOT NULL,
	`commit` text NOT NULL,
	`rule_id` text,
	`chosen` integer DEFAULT false NOT NULL,
	`dockerfile` text NOT NULL,
	`context` text NOT NULL,
	`stage` text NOT NULL,
	`fresh` integer DEFAULT false NOT NULL,
	`replace` integer DEFAULT false NOT NULL,
	`names` text NOT NULL,
	`repositories` text NOT NULL,
	`platform` text NOT NULL,
	`builder_id` text,
	`server` text,
	`content_key` text,
	`digest` text,
	`size_bytes` integer,
	`reused_build` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`returns` integer DEFAULT 0 NOT NULL,
	`alone` integer DEFAULT false NOT NULL,
	`problem` text,
	`action_id` text,
	`requested_at` integer NOT NULL,
	`queued_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`image_id`) REFERENCES `images`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `image_builds_number_unique` ON `image_builds` (`image_id`,`number`);--> statement-breakpoint
CREATE INDEX `image_builds_open_idx` ON `image_builds` (`queued_at`) WHERE "image_builds"."status" IN ('waiting', 'running');--> statement-breakpoint
CREATE INDEX `image_builds_content_idx` ON `image_builds` (`image_id`,`content_key`);--> statement-breakpoint
CREATE TABLE `image_tags` (
	`image_id` text NOT NULL,
	`name` text NOT NULL,
	`moves` integer NOT NULL,
	`build` integer NOT NULL,
	`rank` integer NOT NULL,
	`digest` text NOT NULL,
	`actor_email` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`image_id`, `name`),
	FOREIGN KEY (`image_id`) REFERENCES `images`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `image_tags_updated_idx` ON `image_tags` (`image_id`,`updated_at`);--> statement-breakpoint
CREATE TABLE `image_troubles` (
	`kind` text NOT NULL,
	`subject` text NOT NULL,
	`problem` text NOT NULL,
	`since` integer NOT NULL,
	`looks` integer NOT NULL,
	`looked_at` integer NOT NULL,
	PRIMARY KEY(`kind`, `subject`)
);
