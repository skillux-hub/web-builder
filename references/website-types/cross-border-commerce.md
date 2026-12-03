# Cross-border commerce （跨境商城）

Use for: Sellers shipping physical goods to overseas buyers from their own storefront — the commerce foundation plus international checkout, shipping, duties, and order email. For domestic-only selling use [Commerce](commerce.md); for independent sellers and platform commissions/settlement, use [Marketplace](marketplace.md).

## Scope and workflow

Browse -> variants -> cart -> checkout (PayPal/Stripe) -> order access -> international fulfillment with tracking -> returns/refunds. Reuse the existing commerce assets and schema pack; do not duplicate a second store implementation for this type.

## Module selection

commerce (required), shipping, notifications, after-sales by default; payments, content, media, lists, taxonomy come in as commerce dependencies. Resolve these module names through the [module index](../modules.md); load only selected modules and their applicable dependencies. Suggested modules describe requirements, not prebuilt features.

## Admin and boundaries

Admin by default unless explicitly declined; define an alternative operational path if declined.

Record paymentRequired true without asking again. Confirm target markets, store currency, and duty handling (DDP pre-collected vs DDU buyer-paid). Payment (PayPal/Stripe), logistics (e.g. Easyship), and email (e.g. Resend) run on the seller's own third-party accounts: the capability is env-gated and fail-closed until the seller registers and configures credentials — never claim those services are already live for a store. The seller remains responsible for their own tax registration, filing, and customs compliance.

## Acceptance

Admin SKU change -> public price/stock -> order -> payment sandbox -> shipment with tracking number -> buyer tracking lookup -> return/refund path, including duplicate and last-unit cases.

Use [Verification](../verification.md) for execution evidence and completion status.
