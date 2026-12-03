---
name: web-builder
description: Build or continue template-based websites with Skillux designs, routing business requirements by website type and composing only the needed functional modules into a working application.
---

# Web Builder

Turn a business brief into a working local website with selected Skillux designs and connected workflows. Communicate in the user's language; website language and market follow their own requirements. A static template, generated foundation, or menu is not an implemented business system.

## 1. Establish or resume scope

For an actual website-building run, complete the [Skillux startup login gate](references/skillux.md#startup-login-gate) before requirements intake, template recommendations, generation or implementation. Run `python "<skill>/scripts/skillux.py" login`: it verifies the current session, opens official browser authorization if needed, waits for approval and rechecks the server. Do not merely tell the user to log in or continue while approval is pending. Reuse a verified session without asking for authorization again. Network/unknown-access failures remain blockers, not proof that login or purchase is required.

Check the existing app and `.web-builder/project.json` first. Reuse choices, downloaded versions, and check results; do not reinitialize or overwrite work. Follow [Business requirements](references/business.md) for the brief and defaults. Ask only questions whose missing answers change the current work.

Classify by primary customer workflow using [Website types](references/website-types.md):

| Type | Read when |
| --- | --- |
| [Landing](references/website-types/landing.md) | Single-page campaigns and simple presentations |
| [Business](references/website-types/business.md) | Company, services, cases and multi-page portfolios |
| [Commerce](references/website-types/commerce.md) | Actual online selling/ordering |
| [Cross-border commerce](references/website-types/cross-border-commerce.md) | 跨境商城： overseas buyers, PayPal/Stripe, international shipping/duties, order email (seller-configured accounts) |
| [Content](references/website-types/content.md) | Publishing, articles, magazines, portfolios |
| [Booking](references/website-types/booking.md) | Appointments, reservations, event registration |
| [Education](references/website-types/education.md) | Courses, enrollment, learning delivery |
| [Directory](references/website-types/directory.md) | Searchable listings and publisher submissions |
| [Dashboard](references/website-types/dashboard.md) | Data consoles, SaaS workspaces, internal tools |
| [Tool](references/website-types/tool.md) | Calculators, AI tools, conversion and execution workflows |
| [Community](references/website-types/community.md) | Forums, questions/answers and member-generated discussions |
| [Marketplace](references/website-types/marketplace.md) | Independent sellers/providers transacting through a platform |

Read one primary type; add a secondary type only for a requested hybrid workflow. Industry and template appearance do not determine type. Record `websiteType` and optional `additionalWebsiteTypes` in the brief without changing existing module IDs. Unlisted domains can compose the nearest applicable workflows.

Determine admin need before generation: ask for single-page sites unless already answered; otherwise include admin by default unless explicitly declined. Record `adminRequired` and its source. Preserve an existing decision.

## 2. Compose functional modules

When the selected scope includes categories/classification (`taxonomy`), implement the [classification module](references/modules/taxonomy.md) as a working management workflow with persisted business associations. Include a dedicated admin entry when admin is enabled. Hierarchical categories require a clear, polished interactive tree with expand/collapse, contextual add-child actions and named ancestor paths in pickers; a category text field, flat list hiding parent relationships, or menu placeholder does not complete this module.

Use [Functional modules](references/modules.md) to select and load only relevant rules. Each module owns its data, actions, states, dependencies, and acceptance:

- Shared capabilities: admin governance, lists/bulk operations, media/branding, files/storage, content/rich text, taxonomy, search, SEO, customer/workspace authentication and organization tenancy.
- Business capabilities: commerce, inquiries, bookings, learning, directories, analytics, tool execution, community moderation, multi-seller marketplaces.
- Service lifecycle: notifications, subscriptions, access entitlements and after-sales, only for selected workflows. Paid subscriptions use payments when confirmed; identity, subscription periods and actual access have separate responsibilities.
- Integrations: payments, shipping and SMS, only for workflows that need them. SMS reuses notification orchestration; verification challenges and login remain in authentication.

For SMS selection, use [Country-based SDK recommendations](references/sms-providers.md) to suggest two or three providers from the user's/merchant's known country and actual recipient destinations, preserving existing provider choices.

For shipping selection, use [Country-and-route SDK/API recommendations](references/shipping-providers.md). Start from the user's/merchant's known country, then qualify warehouse origin -> destination and required fulfillment capabilities. Distinguish official SDKs from official REST adapters and preserve established provider choices.

Use [Executable composition](references/composition.md) and `scripts/composition.py --brief <brief.json>` to preview resolved scope. [config/catalog.json](config/catalog.json) owns presets, dependencies, exclusions, and asset layers. Record selection sources; planned modules are not implemented features. Ecommerce requires [Payments](references/modules/payments.md) without asking again whether payments are needed. Establish payment need for other businesses. [Shipping](references/modules/shipping.md) follows actual origin/destination and fulfillment needs. Template widgets do not authorize either module. Admin-only login does not require customer accounts.

## 3. Select designs and acquire templates

Read [Skillux discovery and downloads](references/skillux.md). Recommend 3–5 suitable frontend packs with real covers/previews, style/fit, and purchase status. A cover is product artwork; disclose missing previews. Offer another selection when requested. The user chooses appearance unless they authorize agent selection.

The admin backend is a fixed canonical foundation, not a selectable template. Users choose website type and frontend template only; when admin is required, generation automatically composes the same admin shell/auth/governance/settings, and business packs register menu items/pages/permissions through the admin extension manifest. If the requested dashboard already is the management interface, avoid a duplicate workbench for the same purpose. Check the selected frontend slug with `check`; `owned` lists licenses, not a catalog pass. Follow the [selected-template entitlement gate](references/skillux.md#selected-template-entitlement-gate): when the server confirms purchase is required, proactively open the real detail page, explain buying the template or an applicable membership, and wait until a new server check grants access. Do not advance to generation/download/implementation for that selection while it remains denied. The user completes any purchase; do not buy automatically or assume every membership covers every template.

```bash
python "<skill>/scripts/skillux.py" catalog --role frontend --industry fashion
python "<skill>/scripts/skillux.py" check <slug>
```

## 4. Implement the composed application

Read [Implementation and continuation](references/implementation.md). Save nonsensitive requirements JSON, generate only for new projects, and download selected templates privately. Default to Next.js, TypeScript, Drizzle, and SQLite (better-sqlite3 locally; Drizzle D1 only in a platform-hosting staging copy). Database structure is composable schema packs (`config/schema-packs.json`): compose only selected packs, never one giant all-business schema. Implemented packs are core-settings, commerce, and admin; modules without a pack remain guidance-only until implemented; retain compatible existing architecture. `standard` is industry-neutral; choose `commerce` only for explicit selling/ordering with `orders` and a confirmed currency.

```bash
python "<skill>/scripts/create_project.py" "<new-project>" --brief "<brief.json>"
python "<skill>/scripts/skillux.py" fetch <frontend-slug> --role frontend --project "<project>"
```

Never ask the user to choose or download an admin/backend template. Set `adminRequired: false` before generation to omit the fixed admin assets, routes, models, and credentials. Single-page generation requires an explicit admin decision. Existing projects are not automatically migrated. Read template instructions/generators and migrate real pages/assets; an iframe or brand replacement is insufficient. Protect shared backend code, credentials, and existing work.

For each selected module, connect frontend -> server validation -> persisted data -> admin/operational workflow when applicable. Keep `/`, `/admin`, and `/admin/login` layouts and customer/admin sessions independent. Load the module rules while implementing its surfaces: real pagination for lists, shared image uploads/pickers with proper request limits, rich text with safe rendering, derived page SEO, and working admin governance. Do not create unrequested commerce features in other types.

The generator supplies foundations, not selected business modules or template integration. Keep `businessImplementation` and `templateIntegration` pending until their actual checks pass. Remove fake handlers from connected features; disclose missing payment, shipping, identity, email, and storage configuration.

## 5. Verify and deliver

When admin is enabled, complete the [authenticated admin acceptance gate](references/verification.md#authenticated-admin-acceptance-gate) before delivery. Opening the login screen is insufficient: enter the signed-in workbench, wait for real data on each implemented management page, exercise key saves and refresh persistence, and verify server authorization. Record unexecuted checks explicitly; do not report the backend as working from build or login-entry checks alone.

Read [Verification](references/verification.md), applying shared checks plus only selected module/type checks. Exercise key actions in isolated local data or sandboxes and verify visible feedback, server results, persistence, authorization, failure cases, and relevant concurrency. Build/typechecks/screenshots alone do not prove working behavior. Inspect actual desktop/mobile pages and text/background contrast after design migration.

Record checks and cleanup in continuation state, distinguishing verified interaction, compile/visual-only, unexecuted, and blocked work. Deliver the complete local project with absolute path, startup/access instructions, template versions, results, and remaining configuration. Deployment and purchases are not default delivery actions.

Do not bundle the remote template library or alter purchase records. If the catalog is unavailable, preserve requirements/selections and report the blocker. Use legitimate local templates when specified by the user.
