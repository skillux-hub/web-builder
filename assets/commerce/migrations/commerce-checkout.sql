-- Commerce checkout (schema pack commerce@3.0.0, migration 0002):
-- real PayPal/Stripe checkout references, coupons, manual tax rates and an
-- order amount breakdown. Existing orders keep payable `total`; breakdown
-- columns default to 0 for pre-0002 rows. Tax thresholds/reporting are based
-- on sales amounts (gross/net), never on the tax amount itself.
ALTER TABLE `Order` ADD `subtotalMinor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `Order` ADD `discountMinor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `Order` ADD `shippingMinor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `Order` ADD `taxMinor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `Order` ADD `netSalesMinor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `Order` ADD `dutiesMinor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `Order` ADD `dutiesMode` text;--> statement-breakpoint
ALTER TABLE `Order` ADD `couponCode` text;--> statement-breakpoint
ALTER TABLE `Order` ADD `taxCountry` text;--> statement-breakpoint
ALTER TABLE `Order` ADD `taxState` text;--> statement-breakpoint
ALTER TABLE `Order` ADD `taxRateBps` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `Order` ADD `taxInclusive` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `Order` ADD `checkoutProvider` text;--> statement-breakpoint
ALTER TABLE `Order` ADD `checkoutReference` text;--> statement-breakpoint
ALTER TABLE `PaymentEvent` ADD `provider` text;--> statement-breakpoint
ALTER TABLE `PaymentEvent` ADD `reference` text;--> statement-breakpoint
ALTER TABLE `PaymentEvent` ADD `amountMinor` integer;--> statement-breakpoint
ALTER TABLE `PaymentEvent` ADD `currency` text;--> statement-breakpoint
CREATE TABLE `Coupon` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`kind` text NOT NULL,
	`value` integer NOT NULL,
	`minSpendMinor` integer DEFAULT 0 NOT NULL,
	`startsAt` integer,
	`endsAt` integer,
	`usageLimit` integer,
	`usageCount` integer DEFAULT 0 NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	CONSTRAINT "Coupon_value_positive" CHECK("Coupon"."value" > 0),
	CONSTRAINT "Coupon_usageCount_nonnegative" CHECK("Coupon"."usageCount" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `Coupon_code_unique` ON `Coupon` (`code`);--> statement-breakpoint
CREATE TABLE `TaxRate` (
	`id` text PRIMARY KEY NOT NULL,
	`country` text NOT NULL,
	`state` text DEFAULT '' NOT NULL,
	`rateBps` integer NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	CONSTRAINT "TaxRate_rateBps_range" CHECK("TaxRate"."rateBps" >= 0 AND "TaxRate"."rateBps" <= 10000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `TaxRate_country_state_key` ON `TaxRate` (`country`,`state`);--> statement-breakpoint
-- Race-safe coupon redemption: the order insert itself revalidates the
-- coupon and increments usage in the same atomic batch/transaction, so two
-- concurrent checkouts cannot both spend the last redemption.
CREATE TRIGGER `Order_redeem_coupon`
BEFORE INSERT ON `Order`
WHEN NEW.`couponCode` IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'Coupon unavailable')
  WHERE NOT EXISTS (
    SELECT 1 FROM `Coupon`
    WHERE `Coupon`.`code` = NEW.`couponCode`
      AND `Coupon`.`active` = 1
      AND (`Coupon`.`startsAt` IS NULL OR `Coupon`.`startsAt` <= NEW.`createdAt`)
      AND (`Coupon`.`endsAt` IS NULL OR `Coupon`.`endsAt` >= NEW.`createdAt`)
      AND (`Coupon`.`usageLimit` IS NULL OR `Coupon`.`usageCount` < `Coupon`.`usageLimit`)
  );
  UPDATE `Coupon` SET `usageCount` = `usageCount` + 1
  WHERE `Coupon`.`code` = NEW.`couponCode`;
END;
--> statement-breakpoint
-- Payment events now also record the provider reference (PayPal capture id /
-- Stripe payment intent id) onto the order for the existing refund flow, and
-- release a coupon redemption when payment fails.
DROP TRIGGER `PaymentEvent_apply_outcome`;--> statement-breakpoint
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
  UPDATE `Coupon`
  SET `usageCount` = MAX(`usageCount` - 1, 0)
  WHERE NEW.`outcome` = 'failure'
    AND `Coupon`.`code` = (SELECT `couponCode` FROM `Order` WHERE `Order`.`id` = NEW.`orderId`);
  UPDATE `Order`
  SET `status` = CASE WHEN NEW.`outcome` = 'success' THEN 'PAID' ELSE 'PAYMENT_FAILED' END,
      `paymentProvider` = COALESCE(NEW.`provider`, `paymentProvider`),
      `paymentReference` = COALESCE(NEW.`reference`, `paymentReference`)
  WHERE `Order`.`id` = NEW.`orderId`;
END;
--> statement-breakpoint
-- Cancellation releases stock and the coupon redemption together.
DROP TRIGGER `Order_cancel_return_stock`;--> statement-breakpoint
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
  UPDATE `Coupon`
  SET `usageCount` = MAX(`usageCount` - 1, 0)
  WHERE `Coupon`.`code` = NEW.`couponCode`;
END;
