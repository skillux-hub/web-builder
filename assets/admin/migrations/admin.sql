CREATE TABLE `AdminSession` (
	`tokenHash` text PRIMARY KEY NOT NULL,
	`adminId` text NOT NULL,
	`expiresAt` integer NOT NULL,
	FOREIGN KEY (`adminId`) REFERENCES `Admin`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `Admin` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`passwordHash` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`roleId` text,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`roleId`) REFERENCES `Role`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `Admin_email_unique` ON `Admin` (`email`);--> statement-breakpoint
CREATE TABLE `AuditLog` (
	`id` text PRIMARY KEY NOT NULL,
	`actorId` text,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`target` text DEFAULT '' NOT NULL,
	`details` text DEFAULT '{}' NOT NULL,
	`success` integer DEFAULT true NOT NULL,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `AuditLog_createdAt_idx` ON `AuditLog` (`createdAt`);--> statement-breakpoint
CREATE TABLE `LoginThrottle` (
	`key` text PRIMARY KEY NOT NULL,
	`attempts` integer NOT NULL,
	`resetAt` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `Role` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`permissionsJson` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `Role_slug_unique` ON `Role` (`slug`);
--> statement-breakpoint
CREATE TRIGGER `Admin_keep_last_owner`
BEFORE UPDATE OF `active`, `roleId` ON `Admin`
WHEN OLD.`active` = 1
  AND EXISTS (SELECT 1 FROM `Role` WHERE `Role`.`id` = OLD.`roleId` AND `Role`.`slug` = 'owner')
  AND (
    NEW.`active` = 0
    OR NOT EXISTS (SELECT 1 FROM `Role` WHERE `Role`.`id` = NEW.`roleId` AND `Role`.`slug` = 'owner')
  )
  AND (
    SELECT COUNT(*) FROM `Admin`
    JOIN `Role` ON `Role`.`id` = `Admin`.`roleId`
    WHERE `Admin`.`active` = 1 AND `Role`.`slug` = 'owner'
  ) <= 1
BEGIN
  SELECT RAISE(ABORT, 'Keep at least one active Owner');
END;
