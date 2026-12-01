# Fine-Grained Shop Permissions & Demoted Owner Fix

## Overview

PRiSM previously split shop authorization across two loosely coupled mechanisms:
- `shop_members.role` (`owner` | `staff`), controlling shop entry, member management, and a few platform routes.
- `staff_users.role` (`owner` | `manager` | `viewer`) + `status` (`active` | `disabled`), linked via `shop_staff_accounts`, controlling billing routes and resource configuration.

This split caused two problems:
1. **Demoted owner retention bug**: Changing an existing `owner` to `staff` updated `shop_members.role` without revoking `staff_users`, leaving the demoted member with active `staff_users.role = 'owner'` (evaluated as `manager` on writes while `GET /billing-members` returned `"owner"` and the dropdown displayed `"无"`).
2. **Coarse-grained access control**: Staff could only be granted all-or-nothing read (`viewer`) or full management (`manager`) across billing and resources, with no way to separate front-desk checkout, balance adjustments, order reviews, physical device operation, resource configuration, pricing, assets, financial reports, or audit logs.

This design fixes the demotion bug structurally and introduces a unified, fine-grained permission model shared across backend routes, Bot/MCP channels, and the merchant web console.

## Permission Model (`@prism/core`)

### Atomic Permissions (18 keys across 7 domains)

Write/manage permissions automatically imply their corresponding read permissions (`normalizeShopPermissions` enforces closure; `toggleShopPermission` cascades both enabling prerequisites and disabling dependents):

| Domain | Permission | Implies | Scope |
|---|---|---|---|
| Sessions & Cashier | `sessions.read` | — | View live players, active sessions, estimated bills |
| | `sessions.operate` | `sessions.read` | Start/stop sessions, confirm checkout, cashier visits & payments, bulk checkout |
| | `sessions.override` | `sessions.operate` | Checkout price override, quick recharge during checkout |
| Players & Balances | `players.read` | — | View player roster, profiles, holdings, ledger, identities, redeem records |
| | `players.manage` | `players.read` | Create/enable/disable players, bind/unbind identities, edit player options & report exclusions |
| | `players.balance` | `players.read` | Adjust wallet balance, grant/adjust player assets |
| Orders | `orders.read` | — | View self-service recharge/gift orders, kiosk orders, and payment proofs |
| | `orders.manage` | `orders.read` | Approve/reject/fulfill orders, adjust kiosk stock |
| Resources & Devices | `resources.read` | — | View resources, live states, occupancy, groups, nodes, beacons, HA/TTLock status, device logs |
| | `resources.operate` | `resources.read` | Control physical devices (power, door, coin, card, key, climate, table, host commands/refresh) |
| | `resources.manage` | `resources.read` | Create/edit/delete resources, groups, nodes, HA connections, TTLock lock credentials, idle power, device global settings |
| Pricing | `pricing.read` | — | View pricing plans, scheduled price changes, resource bindings, billing simulator |
| | `pricing.manage` | `pricing.read` | Create/edit/archive plans, schedule price changes, edit bindings |
| Assets & Store | `assets.read` | — | View asset definitions, pricing effects, presents, redeem codes, gift store, identity groups |
| | `assets.manage` | `assets.read` | Manage assets, effects, presents, redeem codes, gift store & payment QR/channels, identity groups |
| Reports & Audit | `reports.read` | — | View analytics/revenue reports, checkout history, CSV export, dashboard revenue KPIs |
| | `reports.manage` | `reports.read` | Archive/unarchive checkouts, edit report analytics settings |
| | `audit.read` | — | View unified shop events, operation history, login events |

### Owner-Only Capabilities (Never Delegated)

Shop owners (`shop_members.role = 'owner'`) and platform administrators (`users.role = 'admin'`) inherently have full access, including owner-only operations:
- Shop profile (name, hero image), shop deletion, setup guide
- Billing setup & operating mode toggles (`billing/setup`, `billing-settings`, cashier switch)
- Player entry registration settings, privacy mode, identity conversion
- Location geofence & beacon verification settings
- LLM model & receipt auto-verification settings
- Shop data backup export/import
- Member & permission management

### Presets

- `none`: `[]`
- `viewer`: all 7 `*.read` permissions
- `cashier`: `sessions.operate`, `players.read`, `orders.manage`, `resources.operate` (plus implied reads)
- `operator`: `resources.operate`, `resources.manage`, `audit.read` (plus implied reads)
- `manager`: all 18 staff permissions

## Data Model, Migration & Demotion Fix

### Single Source of Truth

- Add `permissions_json TEXT NOT NULL DEFAULT '[]'` to `shop_members`.
- `shop_members` is the sole authority for member access:
  - `role = 'owner'` always has full access; `permissions_json` stays `'[]'`.
  - `role = 'staff'` derives access solely from `parseShopPermissionsJson(permissions_json)`.
- `staff_users` + `shop_staff_accounts` remain as actor identity records for foreign keys, audit attribution, and standalone runtime compatibility. Whenever a member's permissions or role change via config events, `staff_access` updates `staff_users` in the same atomic commit:
  - Any write/operate permission → `role = 'manager', status = 'active'`
  - Read-only permissions → `role = 'viewer', status = 'active'`
  - Empty permissions → `role = 'viewer', status = 'disabled'`

### Owner Demotion Fix

- When `POST /api/v1/merchant/shop-members` demotes an existing `owner` to `staff`, the atomic event commit:
  1. Updates `shop_members` to `role = 'staff', permissions_json = '[]'` (still enforcing the `LAST_OWNER_REQUIRED` invariant).
  2. Emits `billingAccessRevocation` to disable the member's `staff_users` row.

### Database Migration

A new timestamped migration:
1. Adds `permissions_json TEXT NOT NULL DEFAULT '[]'` to `shop_members`.
2. Clears historical demoted-owner leftovers (`shop_members.role = 'staff'` with `staff_users.role = 'owner'`) to `permissions_json = '[]'` and `staff_users.status = 'disabled'`.
3. Migrates existing active `manager` staff to the `manager` preset (18 permissions) and active `viewer` staff to the `viewer` preset (7 read permissions).

## Backend Authorization & Channel Alignment

### Unified Auth Middleware (`packages/server/src/middleware/auth.ts`)

- `resolveShopAccess(c, shopOrId)` resolves `{ isOwner, staffId, staffRole, permissions }` for platform cookies/tokens, platform admins, and standalone `admin_sessions`.
- `requireShopMember`, `requireShopOwner`, `requireShopPermission`, and `requireShopAnyPermission` replace ad-hoc `staffPrincipal`, `canConfigureResource`, and inline SQL queries across both `/api/v1/shops/:code/*` and `/api/v1/merchant/*`.
- `GET /api/v1/shops/:code/staff/me` uses `requireShopMember` so zero-permission staff load cleanly with `{ role: "none", isOwner: false, canWrite: false, permissions: [] }`.
- `GET/PUT /api/v1/shops/:code/staff/device-settings` exposes device-only global settings (`operations.coinCooldownMs`, `ttLockConnection`) under `resources.manage`, keeping `GET/PUT /staff/settings` strictly owner-only.
- `GET /api/v1/merchant/shop-members` returns `permissions` on each member; `PUT /api/v1/merchant/shop-members/:id/permissions` updates fine-grained permissions; legacy `GET/PUT /api/v1/shops/:code/billing-members` stays backward-compatible.

### Bot & MCP Alignment

- **MCP**: Each `McpPermission` maps to required shop permissions; OAuth consent and runtime tool execution intersect requested MCP permissions with the user's actual shop permissions.
- **Bot**: `botConfigView` only lists staff accounts with owner status or at least one operational permission, and `writableStaffOfAccount` checks the specific required shop permission before executing bot-triggered staff mutations.

## Frontend Visibility & Member Permission UI

- `MerchantContext` provides `isOwner`, `owner`, `permissions`, `can(perm)`, and `canAny(...perms)`.
- Sidebar tabs, settings groups, sub-tabs, dashboard widgets, and action buttons are hidden whenever the user lacks the corresponding permission, and unauthorized endpoints are not fetched.
- Direct navigation to an unauthorized route redirects to the first accessible tab; zero-permission staff see a clear empty-state explanation.
- `MembersPanel` in `ShopDetails.tsx` provides member role promotion/demotion (with demotion warning), preset quick-apply buttons, and a domain-grouped permission matrix editor with live dependency cascading.
