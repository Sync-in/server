CREATE TABLE IF NOT EXISTS `files_favorites` (
	`userId` bigint unsigned NOT NULL,
	`fileId` bigint unsigned NOT NULL,
	`createdAt` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `files_favorites_userId_fileId_pk` PRIMARY KEY(`userId`,`fileId`)
);
--> statement-breakpoint
ALTER TABLE `users` ADD COLUMN IF NOT EXISTS `externalId` varchar(255);--> statement-breakpoint
ALTER TABLE `users` ADD UNIQUE KEY IF NOT EXISTS `external_id_idx` (`externalId`);--> statement-breakpoint
ALTER TABLE `files_favorites`
  ADD CONSTRAINT `files_favorites_userId_users_id_fk` FOREIGN KEY IF NOT EXISTS (`userId`)
  REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `files_favorites`
  ADD CONSTRAINT `files_favorites_fileId_files_id_fk` FOREIGN KEY IF NOT EXISTS (`fileId`)
  REFERENCES `files`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `file_idx` ON `files_favorites` (`fileId`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `user_created_idx` ON `files_favorites` (`userId`,`createdAt`);
