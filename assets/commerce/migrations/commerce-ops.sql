CREATE TABLE `AbandonedCart` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`itemsJson` text DEFAULT '[]' NOT NULL,
	`totalMinor` integer DEFAULT 0 NOT NULL,
	`currency` text NOT NULL,
	`status` text DEFAULT 'OPEN' NOT NULL,
	`recoveryTokenHash` text NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `EmailOutbox` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`recipient` text NOT NULL,
	`subject` text NOT NULL,
	`status` text DEFAULT 'QUEUED' NOT NULL,
	`providerMessageId` text,
	`dedupeKey` text NOT NULL,
	`error` text,
	`sentAt` integer,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `EmailOutbox_dedupeKey_unique` ON `EmailOutbox` (`dedupeKey`);--> statement-breakpoint
CREATE TABLE `MarketingBroadcast` (
	`id` text PRIMARY KEY NOT NULL,
	`segmentId` text NOT NULL,
	`subject` text NOT NULL,
	`status` text DEFAULT 'DRAFT' NOT NULL,
	`resendBroadcastId` text,
	`recipientCount` integer DEFAULT 0 NOT NULL,
	`error` text,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`segmentId`) REFERENCES `MarketingSegment`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `MarketingContact` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`consentStatus` text DEFAULT 'SUBSCRIBED' NOT NULL,
	`source` text DEFAULT 'storefront' NOT NULL,
	`resendContactId` text,
	`unsubscribeTokenHash` text NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `MarketingContact_email_unique` ON `MarketingContact` (`email`);--> statement-breakpoint
CREATE TABLE `MarketingSegment` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`resendSegmentId` text,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `MarketingSegment_name_unique` ON `MarketingSegment` (`name`);--> statement-breakpoint
CREATE TABLE `Refund` (
	`id` text PRIMARY KEY NOT NULL,
	`orderId` text NOT NULL,
	`returnRequestId` text,
	`provider` text NOT NULL,
	`providerPaymentId` text NOT NULL,
	`providerRefundId` text,
	`amountMinor` integer NOT NULL,
	`currency` text NOT NULL,
	`status` text DEFAULT 'PENDING' NOT NULL,
	`idempotencyKey` text NOT NULL,
	`error` text,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "Refund_amountMinor_positive" CHECK("Refund"."amountMinor" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `Refund_idempotencyKey_unique` ON `Refund` (`idempotencyKey`);--> statement-breakpoint
CREATE INDEX `Refund_orderId_idx` ON `Refund` (`orderId`);--> statement-breakpoint
CREATE TABLE `ReturnRequest` (
	`id` text PRIMARY KEY NOT NULL,
	`orderId` text NOT NULL,
	`status` text DEFAULT 'REQUESTED' NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`itemsJson` text DEFAULT '[]' NOT NULL,
	`refundAmountMinor` integer,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ReturnRequest_orderId_idx` ON `ReturnRequest` (`orderId`);--> statement-breakpoint
CREATE TABLE `Shipment` (
	`id` text PRIMARY KEY NOT NULL,
	`orderId` text NOT NULL,
	`direction` text DEFAULT 'outbound' NOT NULL,
	`provider` text DEFAULT 'easyship' NOT NULL,
	`providerShipmentId` text,
	`courierServiceId` text,
	`courierName` text,
	`trackingNumber` text,
	`trackingUrl` text,
	`labelState` text DEFAULT 'not_created' NOT NULL,
	`status` text DEFAULT 'CREATED' NOT NULL,
	`quotedTotalMinor` integer,
	`dutiesMinor` integer,
	`taxesMinor` integer,
	`currency` text,
	`returnRequestId` text,
	`trackingJson` text DEFAULT '[]' NOT NULL,
	`lastError` text,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `Shipment_providerShipmentId_unique` ON `Shipment` (`providerShipmentId`);--> statement-breakpoint
CREATE INDEX `Shipment_orderId_idx` ON `Shipment` (`orderId`);--> statement-breakpoint
ALTER TABLE `Order` ADD `paymentProvider` text;--> statement-breakpoint
ALTER TABLE `Order` ADD `paymentReference` text;