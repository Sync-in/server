ALTER TABLE `users` ADD COLUMN IF NOT EXISTS `versionsEnabled` boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `spaces` ADD COLUMN IF NOT EXISTS `versionsEnabled` boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `shares` ADD COLUMN IF NOT EXISTS `versionsEnabled` boolean DEFAULT true NOT NULL;
