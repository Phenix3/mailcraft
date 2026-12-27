ALTER TABLE `automationDeliveries` ADD `refusalCount` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `automationDeliveries` ADD `nextAttemptAt` bigint;