CREATE TABLE `Category` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `Category_name_unique` ON `Category` (`name`);--> statement-breakpoint
CREATE TABLE `OrderItem` (
	`id` text PRIMARY KEY NOT NULL,
	`orderId` text NOT NULL,
	`variantId` text NOT NULL,
	`name` text NOT NULL,
	`sku` text NOT NULL,
	`size` text NOT NULL,
	`color` text NOT NULL,
	`quantity` integer NOT NULL,
	`unitPrice` integer NOT NULL,
	FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "OrderItem_quantity_positive" CHECK("OrderItem"."quantity" > 0),
	CONSTRAINT "OrderItem_unitPrice_nonnegative" CHECK("OrderItem"."unitPrice" >= 0)
);
--> statement-breakpoint
CREATE INDEX `OrderItem_orderId_idx` ON `OrderItem` (`orderId`);--> statement-breakpoint
CREATE TABLE `Order` (
	`id` text PRIMARY KEY NOT NULL,
	`idempotencyKey` text NOT NULL,
	`requestHash` text NOT NULL,
	`accessHash` text NOT NULL,
	`customerName` text NOT NULL,
	`email` text NOT NULL,
	`address` text NOT NULL,
	`currency` text NOT NULL,
	`total` integer NOT NULL,
	`status` text DEFAULT 'PENDING' NOT NULL,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `Order_idempotencyKey_unique` ON `Order` (`idempotencyKey`);--> statement-breakpoint
CREATE TABLE `PaymentEvent` (
	`id` text PRIMARY KEY NOT NULL,
	`orderId` text NOT NULL,
	`outcome` text NOT NULL,
	FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `Product` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`image` text DEFAULT '' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`categoryId` text NOT NULL,
	FOREIGN KEY (`categoryId`) REFERENCES `Category`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `Variant` (
	`id` text PRIMARY KEY NOT NULL,
	`productId` text NOT NULL,
	`sku` text NOT NULL,
	`size` text NOT NULL,
	`color` text NOT NULL,
	`price` integer NOT NULL,
	`stock` integer NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`productId`) REFERENCES `Product`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "Variant_price_nonnegative" CHECK("Variant"."price" >= 0),
	CONSTRAINT "Variant_stock_nonnegative" CHECK("Variant"."stock" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `Variant_sku_unique` ON `Variant` (`sku`);--> statement-breakpoint
CREATE UNIQUE INDEX `Variant_productId_size_color_key` ON `Variant` (`productId`,`size`,`color`);
--> statement-breakpoint
-- Foundation invariants (dialect-specific migration SQL; business code stays portable).
CREATE TRIGGER `OrderItem_reserve_stock`
BEFORE INSERT ON `OrderItem`
BEGIN
  SELECT RAISE(ABORT, 'Product unavailable')
  WHERE NOT EXISTS (
    SELECT 1 FROM `Variant`
    JOIN `Product` ON `Product`.`id` = `Variant`.`productId`
    WHERE `Variant`.`id` = NEW.`variantId` AND `Variant`.`active` = 1 AND `Product`.`active` = 1
  );
  SELECT RAISE(ABORT, 'Insufficient stock')
  WHERE EXISTS (
    SELECT 1 FROM `Variant`
    WHERE `Variant`.`id` = NEW.`variantId` AND `Variant`.`stock` < NEW.`quantity`
  );
  UPDATE `Variant` SET `stock` = `stock` - NEW.`quantity`
  WHERE `Variant`.`id` = NEW.`variantId`;
END;
--> statement-breakpoint
CREATE TRIGGER `PaymentEvent_apply_outcome`
BEFORE INSERT ON `PaymentEvent`
BEGIN
  SELECT RAISE(ABORT, 'Order not found')
  WHERE NOT EXISTS (SELECT 1 FROM `Order` WHERE `Order`.`id` = NEW.`orderId`);
  SELECT RAISE(ABORT, 'Order cannot accept payment')
  WHERE EXISTS (
    SELECT 1 FROM `Order`
    WHERE `Order`.`id` = NEW.`orderId` AND `Order`.`status` <> 'PENDING'
  );
  UPDATE `Variant`
  SET `stock` = `stock` + COALESCE((
    SELECT `OrderItem`.`quantity` FROM `OrderItem`
    WHERE `OrderItem`.`orderId` = NEW.`orderId` AND `OrderItem`.`variantId` = `Variant`.`id`
  ), 0)
  WHERE NEW.`outcome` = 'failure'
    AND `Variant`.`id` IN (
      SELECT `OrderItem`.`variantId` FROM `OrderItem` WHERE `OrderItem`.`orderId` = NEW.`orderId`
    );
  UPDATE `Order`
  SET `status` = CASE WHEN NEW.`outcome` = 'success' THEN 'PAID' ELSE 'PAYMENT_FAILED' END
  WHERE `Order`.`id` = NEW.`orderId`;
END;
--> statement-breakpoint
CREATE TRIGGER `Order_cancel_return_stock`
AFTER UPDATE OF `status` ON `Order`
WHEN OLD.`status` = 'PENDING' AND NEW.`status` = 'CANCELLED'
BEGIN
  UPDATE `Variant`
  SET `stock` = `stock` + COALESCE((
    SELECT `OrderItem`.`quantity` FROM `OrderItem`
    WHERE `OrderItem`.`orderId` = NEW.`id` AND `OrderItem`.`variantId` = `Variant`.`id`
  ), 0)
  WHERE `Variant`.`id` IN (
    SELECT `OrderItem`.`variantId` FROM `OrderItem` WHERE `OrderItem`.`orderId` = NEW.`id`
  );
END;
