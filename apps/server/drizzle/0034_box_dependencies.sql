CREATE TABLE `box_dependency_reports` (
	`project_name` text NOT NULL,
	`service_name` text NOT NULL,
	`report` text,
	`last_update` text,
	PRIMARY KEY(`project_name`, `service_name`),
	FOREIGN KEY (`project_name`,`service_name`) REFERENCES `services`(`project_name`,`name`) ON UPDATE no action ON DELETE cascade
);
