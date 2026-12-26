CREATE TABLE `smtpSends` (
	`id` int AUTO_INCREMENT NOT NULL,
	`smtpProfileId` int NOT NULL,
	`sentAt` bigint NOT NULL,
	CONSTRAINT `smtpSends_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `campaigns` ADD `resumeAt` bigint;--> statement-breakpoint
ALTER TABLE `smtpProfiles` ADD `hourlyLimit` int;--> statement-breakpoint
CREATE INDEX `smtp_sends_profile_sent_idx` ON `smtpSends` (`smtpProfileId`,`sentAt`);--> statement-breakpoint
CREATE INDEX `smtp_sends_sent_idx` ON `smtpSends` (`sentAt`);