# PRiSM platform merge

The unified platform lives in `packages/platform` (Worker) and `packages/prism-web` (React). The standalone runtime remains available for API compatibility; React is the sole merchant management client. HINATA Go and its App Clip use device links for the complete native in-store flow. Account settings and merchant management belong to Web.

## API

Canonical JSON APIs use `/api/v1`, successful `{ data: ... }` responses and failed `{ error: { code, message, details? } }` responses with HTTP status codes. Redirects, association documents and binary assets are not wrapped. `/rpc` and the imported platform's unversioned `/api` are temporary compatibility adapters. New clients must use v1. Hosted billing routes are scoped under `/api/v1/shops/:shopCode/{player,staff,integration}`. The platform resolves the shop and identity before constructing billing dependencies; a body-supplied player or shop ID is not authentication.

## Storage and migration

All 29 billing tables use `shop_id`. Primary/unique keys, foreign keys, reads, writes, reports and operation leases are scoped. Standalone compatibility defaults to the explicit `legacy` scope. Hosted code must pass the authorized shop ID. D1 and SQLite use the same schema and repository implementation. Migration 0016 rebuilds tables and copies existing rows into `legacy`; 0017 adds global account/platform tables without resetting existing account data. Existing ArcadeLink auth `sessions` must be imported as `auth_sessions`.

Stop old writers and take a backup before production migration. Do not apply migration 0017 to an ArcadeLink database: the destination is a migrated PRiSM database. Import ArcadeLink rows separately with explicit columns, preserving IDs. The merger starts every imported shop with optional location checks off; the owner enables the unified policy after reviewing the mapping. Store mapping and staff-account mapping must be explicit. Do not merge by nickname or external identities across shops.

Player membership and external platform bindings are per shop. A binding contains `provider` and `subject`, for example `onebot:114514` or `telegram:114514`; matching values across providers are different identities. Binding codes expire after five minutes, are stored as hashes and consumed atomically on successful confirmation. The owner controls `identityBindingRequired` (default on); when off, a signed-in Web account can create its shop player without an external binding. Bot auto-registration remains a separate setting. Location policy applies independently to Web device and admission operations.

## Receiver compatibility

The deployed receiver project is `hinata-io` (`clients/hinata-io`, formerly `hinata-aimeio-rs`). Its remote backend accepts E2EE V1/V2 card messages. KEY_PRESS requires encryption, expiration, a valid key and count (1–20); its replay cache uses message IDs. HTTP relay acceptance is not physical card-read confirmation. Keep current receiver protocol and identifiers.

A receiver can also connect to this platform directly instead of through an external relay. Direct mode authenticates the WebSocket upgrade with a Bearer device token, so it carries no E2EE password, and it is the only mode in which the platform observes `event.cardConsumed` — the confirmation that a card actually reached the game, which relay acceptance alone cannot prove. External-relay machines keep their existing configuration and identifiers untouched; the two modes coexist per device. See [外部入口与机器软件接入指南](integrations-and-machines.md).

## Validation record (2026-09-12)

- 443 Bun tests, TypeScript checks, 47 Koishi tests, Web build and Wrangler dry-run passed. Transactional checkout, shop isolation, platform proof, current staff membership, optional location, idempotent money operations and concurrent ticket claiming have runnable regression checks.
- Production exports were obtained read-only via Wrangler on 2026-09-11, and remain outside Git in the private local Codex directory. Canonical content hashes match for all 29 billing tables and all 12 ArcadeLink tables after the explicitly mapped local rehearsal; no foreign-key errors. 11 global accounts and 6 shops were preserved. This local mapping is a rehearsal, not an approved production store mapping.
- Browser acceptance used only synthetic local data: mobile player list, recharge (100 → 125), checkout and removal from the in-shop list, pricing edit, asset creation, and location settings save. Physical receiver delivery, production OAuth and real iPhone NFC/App Clip invocation still require on-site acceptance after deployment configuration.

## Merchant Web

The store location form displays a read-only time zone next to its map and coordinates, both during creation and under Settings → Store details, location and time zone. Map clicks, GPS and coordinate edits immediately resolve the zone using the shared offline geographic lookup. The hint explains that display and rule editing use the location's zone while billing executes in UTC. `POST /api/v1/merchant/shops` and `PATCH /api/v1/merchant/shops/:id` calculate the IANA zone from WGS84 coordinates on the server and ignore client zone overrides. Lists and save responses include `timeZone`. Location and `store.profile` update atomically without shifting or publishing pricing, and the workspace refreshes its zone and settings after saving. Legacy settings writes also enforce the location zone. After UTC pricing migration, the first platform request atomically backfills existing shops' display zones once under the `shop-location-time-zone-v1` marker; failed batches roll back and retries skip completed work.

The merchant workspace is `/merchant/:shopCode/:section?`, with one navigation for devices, players currently in the store, players, pricing, assets, records and settings. Billing tabs appear only when billing is enabled. Legacy `/billing` URLs redirect into this workspace. Creating a store starts with an operating-mode choice; billing setup creates the paid/gift balance definitions, default admission rule and a Bot credential in the same D1 batch as the store. The credential is shown once. Advanced time rules use a 24-hour SVG ring backed by the existing pricing-timeline preview endpoint, including priorities, dates, time zones and caps.

A device is an independent identity and QR/NFC destination. It may have **zero**, one or several capabilities: one Home Assistant power binding, one HINATA IO binding and a TTLock lock ID. No binding is mandatory, and an empty device has an empty player operation area. Existing `machines` IDs and `/t/:shopCode/:publicId` links are retained by migration 0018; `kind` is only a compatibility display hint, never a capability constraint. Both HA connection secrets and IO URLs/passwords are encrypted at rest using the existing platform key. Since migration 0037 each capability is a row of `device_capabilities` instead of a `machines` column (see `integrations-and-machines.md`). Legacy settings registries (`devices.homeassistant`, `devices.hinata_io`, `devices.ttlock`) are adopted automatically as devices the first time a shop's device list is read, under deterministic IDs, with the old entity/registry ID kept as an alias; the registry is then removed. `scripts/import-legacy-devices.ts` and the device editor's legacy picker were removed. Devices are never merged just because their names are similar.

An entrance QR opens the same device session as a machine QR. Bound TTLock doors honor the shop’s binding requirement even without billing. If billing is enabled, explicit admission consent precedes entry and password creation; an existing entry is reused. The TTLock password is valid for three minutes. Losing the door response never silently stops billing. A machine with HA shows power-on while off and coins/cards after HA confirms on; a failed/unknown HA state still allows card and coin use. Only an explicit off state blocks those actions. HA works without billing. The store's check-in location flag applies to door actions, and its machine flag applies to power/coin/card actions. Current HINATA Go/App Clip render device capabilities, platform verification, admission, door codes, power/cards/coins, balances, redemption, history and checkout natively, alongside the Web experience. They ignore `webOnly` for flow selection; that field remains a compatibility hint for older app releases. Account settings remain on Web and no new store dashboard entry is added to the native app.

All platform device actions use the logical ID in `player_operations` and `device_operations`/`device_events`, including card-only stores, and the merchant device dialog shows the same history. Staff power-off requires current store access. Player power-off is rejected. Power, coin and door requests carry operation IDs, and card requests can repeat within the ticket lifetime, each with a distinct audit operation. Coin cooldown is claimed atomically per logical device, shared by manual and automatic coin requests. The optional per-device `coinAfterSwipe` flag defaults off. When enabled, the player page retains the original card picker layout and hides the standalone coin button. After a successful card relay response, the server sends one encrypted KEY_PRESS with a distinct message ID and child command record. Card failure never sends a coin. Cooldown, coin rejection and unknown coin delivery are returned separately from the successful swipe; swipe results remain on the device screen, and neither command is retried automatically. HINATA IO coins require a key code from 1 to 65535 and, through an external relay, a connection password (direct-connected machines authenticate with their device token instead); legacy plaintext card-only devices remain supported. Through an external relay this flow confirms relay acceptance, not the physical game reading the card; a direct-connected machine additionally reports `card.consumed`, which marks the card operation confirmed. Unknown relay results remain pending and are not retried automatically. Legacy platform player/staff/Bot device-command proxies direct users to device pages, preventing the old HA/IO registry from bypassing logical device gates. Standalone billing runtime compatibility endpoints remain separate during migration.

The new navigation deliberately omits business items/orders per the product decision on 2026-09-11. Existing data and compatibility APIs remain; no records are deleted by this UI simplification. Copy is kept to labels and actionable errors. Read-only staff cannot mutate billing or retrieve device secrets, and removed shop members lose billing access even if their historical staff mapping remains. The former Flutter merchant submodule and its build/development scripts have been removed; merchant management uses React.

`bun run dev:platform` serves the unified Worker and built React assets locally. `bun run check:platform` builds and runs Wrangler with `--dry-run`. `wrangler.platform.jsonc` is intentionally a local template: set production D1/KV bindings and the preserved public origin before an explicitly approved cutover.

## Local migration rehearsal

Convert read-only SQL exports into private SQLite snapshot files before using the merger. Keep these files, the manifest and its output outside Git. The manifest maps every single-store billing database to an existing ArcadeLink `shops.id`, and can map historical staff IDs to existing global shop members:

```json
{
  "arcadelink": "arcadelink-source.sqlite",
  "billing": [{ "database": "prism-source.sqlite", "shopId": "existing-shop-uuid" }],
  "staffAccounts": [{ "shopId": "existing-shop-uuid", "userId": "global-user-uuid", "staffId": "existing-staff-id" }]
}
```

Paths are relative to the manifest. `staffAccounts` can be empty; global shop owners are then provisioned on first access. Run `python3 scripts/merge-platform.py /private/manifest.json /private/new-platform.sqlite`. The output must not exist. The command opens source snapshots read-only, verifies schemas and every source table, checks foreign keys, writes migration tracking for 0016/0017 and creates the destination with private permissions. Imported shops keep billing disabled and optional location checks off until an owner reviews the Bot, entry pricing and location policies. The JSON report includes `legacyDeviceRegistries`; these are adopted as devices automatically on first device access after cutover (the Worker must have `URL_ENCRYPTION_KEY`), which also repoints old command references. Keep `URL_ENCRYPTION_KEY` out of manifests, logs and Git. Existing currency codes, identities, operation history and balances are preserved.

The standalone SQLite server automatically backs up and transactionally upgrades a pre-0016 local database on startup. Embedded runtime users must explicitly migrate an old database before schema initialization. For a production cutover, stop all old writers, take fresh snapshots, review actual store/staff mappings, rehearse again, resolve legacy device reports and restore the verified result into a new D1 database. Preserve the original databases for rollback; do not overwrite either source. Configure the existing encrypted-URL key, session secret, MuNET credentials, passkey origin/RP ID and native association IDs before switching the `link.neri.moe` route. New hosted billing APIs coexist with the standalone legacy adapters; legacy billing clients continue to use their old single-store deployment until migrated. See [迁移复盘](migration-incident-2026-09-13.md) for the failure modes and the exact replay order.

## Operation guarantees

Player checkout/redeem/device commands and merchant money/device POSTs carry an `operationId`. Retries with the same ID and payload replay the recorded result; changed payloads conflict. The Web retains pending IDs in session storage through lost responses and reloads. Unknown results remain pending for operator reconciliation. Entry is deduplicated across Web and Bot. Imported active sessions also count as entry when their pricing IDs match the configured ordinary entry rules, without rewriting historical labels.

Machine ticket claiming and its pending operation/audit rows commit in one D1 batch before relay delivery. Each ticket can send once; relay acceptance is recorded as sent, and uncertain delivery is not automatically retried. Neither swipe failure nor closing a client checks out the billing session. Player checkout fails atomically on insufficient funds and continues timing. Used shops and machines cannot be deleted through the new UI/API; machines can be disabled.

For a synthetic local preview: run `bun run dev:all` (or `bun run dev:local` for SQLite mode). Open `http://127.0.0.1:5173/merchant` (or `http://127.0.0.1:8787` for local API). This process binds to loopback with in-memory or local storage and has no production credentials.


The local preview includes `/t/demo/entrance`, `/t/demo/maimai`, `/t/demo/chunithm`, `/t/demo/card-only` and `/t/demo/empty`. Its TTLock, HA and IO endpoints are simulations under `.preview.invalid`; outbound physical-device requests to other hosts are rejected. Restarting the preview resets the fixtures. Production snapshot rehearsal applies migration 0018 after row-hash verification of the original columns, keeping the source snapshots read-only.

The preview also includes a billing-disabled store at `/merchant/lite`, with `/t/lite/lite-auto` (automatic coin), `/t/lite/lite-manual`, `/t/lite/lite-power` (initially off), `/t/lite/lite-unknown` (unavailable HA), `/t/lite/lite-entrance` and `/t/lite/lite-empty`. Its IO mock decrypts E2EE V2 messages and validates single-coin commands. The store has no pricing or currency assets. Nonbilling regression checks cover plaintext cards, encrypted card/coin ordering, shared cooldown, one-time ticket consumption across both login routes, no automatic coin on failed/unknown card delivery, partial coin results and no created billing sessions or platform membership.

Nonbilling TTLock acceptance also verifies that platform binding is required when enabled, the password is issued without admission consent or billing, replay does not create a second password, and no session or currency assets are created. Player-layout browser checks use 390×844 and confirm that unknown HA state still renders the original card picker.

## Player flow revision — 2026-09-12

The player operation surface is QR/NFC → static `/t/:shop/:device` link → expiring `/m#ticket=…` session. Player shop/device lists and all UI links that mint another device session have been removed. Native clients no longer renew expired tickets. `/t/:shop` no longer opens a store dashboard; public player device-list endpoints no longer return operation destinations. Public static links are not physical-presence proof; stores can additionally require geolocation for entry, machine actions and checkout.

### Shop-only surface (`/t/:shopCode`)

A bare shop code with no device segment is the standalone, device-independent shop page. It is the deep-link target for the PRiSM Link Live Activity and Dynamic Island. It is still not a store dashboard: it shows only the signed-in player's own bill, redeem, history and wallet.

- It is served by the SPA, not the Worker: `run_worker_first` lists only the two-segment `/t/*/*`, which mints a machine ticket and redirects to `/m#ticket=…`. The Apple association file claims both shapes (`/t/*/*` and `/t/*`).
- `GET /api/v1/shops/:shopCode` returns `shop.heroUrl` (the same versioned `…/hero?v=<hash>` path the machine payload uses, or `null`) so the shop card matches a device card. It is derived from `hero_data`/`hero_hash`, so a shop without cover art reports `null` rather than a broken path.
- It seeds the shared active shop from the route so the existing bill, redeem, history and wallet surfaces work without a machine. Reading them needs only the session cookie plus the profile's `web-account` identity (`player_identities`; migration 0063 folded the former `shop_player_accounts` table into it).
- Players needing verification see the platform-binding command. When binding is optional, Web can create a membership directly; any later adapter binding reuses the same player.

**Admission is deliberately absent here.** Only a scanned machine ticket proves the player is at a machine, and a shop URL carries no such proof, so this page never starts a session: it settles bills. A player who has not checked in is told to tap the machine NFC tag or scan its QR code. This is the one capability a shop link does not share with a device link; bill, checkout, redeem, history and wallet are identical on both.

A short-lived **0023_remote_entry.sql / 0024_drop_remote_entry.sql** pair added and then removed a device-free entry opt-in within the same change series, before the feature was used; `0024` drops the column, so a database that applied `0023` converges on the same schema. Admission has no server-side switch.

The top-right account name opens logout and, for billed shops, Bill / Redeem / History / Wallet. Each opens a focused dialog or native sheet. Bill loads a preview before checkout. The menu remains available after device ticket consumption so users can settle. There is no combined spending page or bottom spending link. Platform binding codes generate automatically on the binding gate; only the group command and expiry appear, without Bot contact or enrollment copy. Any configured device can show admission consent; non-door admission requires its ticket, matching shop and explicit consent. Door admission is entry that also opens the door: `POST /api/v1/shops/:shop/player/session/start` with `openDoor: true` starts the session and asks the lock for a temporary password side by side, and returns `{session, door}` in one response, so the page switches to the entered view and shows the code in the same render. The code is returned only when entry succeeded; if the lock fails, entry still stands and `door` carries `{error:{code:"DEVICE_UNAVAILABLE"}}`, leaving the new-password action available. Older App Clips still send `door.open` with `consent` to `/api/v1/devices/session/actions`, which keeps working.

Migration **0019_ticket_coin.sql** adds the atomic per-ticket coin claim. A manual coin ticket allows one coin; afterward the disabled button says “已投币”. Card delivery consumes the ticket for every further device action, whether accepted, failed or uncertain. Automatic coin is server-only on auto-enabled devices, follows accepted card delivery, and claims the same per-ticket coin slot. Staff operations retain the existing per-device cooldown. Unknown device actions expire the ticket and preserve pending command records. Power requests use button progress; no action notices are placed above the controls.

Player `pricingSchedule` resolves each selected calendar date through the existing billing timeline builders, including weekdays, priorities, specific dates, absolute date ranges, cross-midnight rules and applicable global caps. This remains an API compatibility view; player clients now display the enabled plans directly with their complete rule periods, conditions, rates, grace and caps. The source review used the private Wrangler production export from 2026-09-11 (weekday overrides, dated New Year promotion and Spring Festival date range), plus the older `mmw_prism.sql` daytime/nighttime rules. Preview data reproduces those rule structures using synthetic records. No production players or credentials are included in the preview or committed.

The account control uses the native iOS 26 glass button and system Menu in App Clip, preserving its existing provider-notice top clearance. Flutter and Web use matching capsule account controls with translucent/blurred surfaces and rounded popup menus.

Player device content keeps 140px of top spacing plus the safe area, matching Flutter and App Clip. The account menu sits independently at the top right, 8px below the safe area. Player task headings use the 32px bold card-selection style. Web dialogs use the existing dialog title style (`text-lg font-semibold`), separate from device-page headings. Native sheets follow their platform title styles.

The player admission view reads `entryPricing`, filtered centrally using the billing engine’s timeline for the current local date. Only rules effective during that date are returned, including overnight carryover from the preceding date; fully overridden, inactive and out-of-date rules are omitted. Rules are deduplicated by ID and retain their complete original overnight time ranges rather than midnight-clipped timeline segments. Empty plans are omitted; fixed entry fees remain. Display order follows descending rule priority. It shows weekday/date conditions and complete overnight periods (for example 22:00–next day 10:00), with no date picker or visible time zone. Absolute date ranges are formatted by the API in the plan time zone and labeled as continuous periods when there is no recurring daily window. The daily `pricingSchedule` response remains available for existing callers. Player task and sheet headings are centered; sheet close controls stay at the right.

Player checkout actions stay at the bottom of the bill dialog/sheet, outside the scrolling receipt, on Web, Flutter and App Clip. The Web dialog uses a fixed header and footer around a bounded scrolling body, preserving checkout access on long bills and small screens. The App Clip's white glass close button uses a 44-point circle and 18-point top/trailing inset, concentric with the sheet's 40-point corner radius; the system glass background is preserved.

Player task typography follows platform conventions: Swift uses Dynamic Type `.title2`; Web approximates its default appearance with a 1.375rem regular system-font heading. Flutter uses its own Material hierarchy, with larger 88-point-minimum card action rows and 22/14 text. The approved shop information/banner card remains unchanged.

YG rehearsal (2026-09-12): uses the existing September 11 prism-yg prism-next snapshot, without further remote D1 operations. Pricing and asset definitions match the source exactly. An isolated tenant copy and new test players exercise platform binding, device admission, password refresh, power, coin/card (the historical rehearsal used single-use controls), automatic coin, redemption, checkout replay and insufficient balance. The 61-minute test visit costs 8 with the source 5-minute grace. Source data is unchanged; hardware and chat delivery are simulated. Screenshot fixtures replay those API responses using the actual three platform views.

The separate prism-neo importer preserves fractional asset quantities, with a regression test; prism-neo data is not used for the YG rehearsal.

Location checks are configured under Settings → Location (`?group=location`) as three independent switches for entry (`checkinGeo`), checkout (`checkoutGeo`), and resource operations (`machineGeo`), alongside the shop's BLE beacon pool status, RSSI threshold, GPS geofence map/radius (no timezone label shown here), and per-resource override index. Transport selection is automatic with BLE strictly preferred whenever an eligible IoT beacon is online and GPS used only as an automatic fallback when no online beacon is available (priority: pinned online beacon → any online shop beacon → GPS geofence). IoT node link state is persisted in `device_state` (`capability='iot', key='link'`) and refreshes open player pages on change. Per-resource overrides (`inherit` / `require` with optional pinned beacon & RSSI / `none`; legacy `ble`/`gps` values normalize to `require`) apply uniformly to all actions on that resource. `locationEnabled` is an aggregate read hint (any flag enabled); legacy writes that explicitly supply it still set all three flags together. Merchant settings, identity quick setup and binding-prompt writes omit it so unrelated edits preserve independent gates. No SQL migration is needed: `rssiThreshold` and per-resource overrides live in `location.settings` in `app_settings`. Entry/resources require being inside; checkout requires being outside. Both player Web and the Swift App Clip / iOS client follow server-resolved per-action `needsLocation` on page blocks instead of reading shop-level switches, so splitting or adding location switches needs no client-side policy logic. BLE policies continue to require a client capable of submitting beacon sightings; this change adds no BLE collection to clients.

platform verification remains scoped to each shop. The global login account only claims that shop’s existing platform profile after verification; it does not transfer verification across shops. Imported profiles keep balances and history, and no automatic global identity merging is performed. Bot framework filters configured by the merchant determine where the binding command is available; neither the API nor the plugin maintains a group allowlist or a direct-message restriction. The plugin uses the actual adapter sender.

Devices can keep HINATA IO card login without enabling coin output: coin key 0 disables coin capability and hides coin actions; card remains available. Successful card login briefly shows completion before allowing another swipe across Web, Flutter and App Clip. Only ticket timeout uses the expired-session page.

Merchant coin configuration keeps the keycode input and automatic-coin checkbox visible when HINATA IO is selected. They are disabled without a connection password. An empty keycode disables coin output (stored as 0); there is no separate enable toggle. The keycode field links to Microsoft Virtual-Key Codes. Existing passwords are retained when the password field is left empty.

Merchant settings use consistent bounded sections and a single member list with inline billing permissions. The workspace caption, player-view link, timezone labels, Bot contact field and device QR caption are removed. Internal store timezone remains unchanged when saving settings. Bot contact is no longer a billing setup prerequisite. Door devices describe only door-code retrieval; admission remains available through any scanned device session.

## Table devices and migration acceptance

A logical device may enable a `table` capability with capacity 2–8 (default 4) and pricing IDs. Web, Flutter and App Clip require a QR/NFC ticket for join/leave. The shop binding requirement is honored; billed stores require admission. Waiting seats persist without table billing. The capacity-reaching join creates all waiting sessions at the same instant in a D1 batch transaction. Replacements at a playing table start immediately. Leaving closes only that player's table session; ordinary admission stays active and checkout includes the closed session. Stale seats after checkout or staff closure do not occupy capacity. Configuration cannot change while seats remain.

Migration 0020 adds table configuration and seats. The snapshot merger now applies all post-platform migrations in order, including 0019/0020. ArcadeLink user/shop/card/device IDs and encrypted values remain intact; sessions become auth_sessions. Sources stay read-only and content digests/foreign keys are checked. Existing ArcadeLink owners need no new account. Other billing sources require an explicit target shop/owner mapping. Retain repositories and databases for rollback until production acceptance.

Bot acceptance includes platform binding, roster, billing and legacy device commands. A valid shop Integration token authorizes automation without player GPS or QR tickets; shop isolation, player status, entry requirements, coin cooldown and staff-command checks still apply. Web/native player endpoints retain their GPS and ticket requirements. See `bot-comparison-2026-09-13.md` for the real Koishi differential run.

## Cloudflare beta deployment

The `prism-link-beta` branch deploys to the separate `prism-link-beta` Worker.
Workers Builds uses repository root `/`, an empty build command, and
deploy command `bun run deploy:beta` (which builds the web app itself). Disable non-production branch builds. The deployment entry points also reject Workers Builds branches other than `PRISM_DEPLOY_BRANCH` (default `main`) before changing the live Worker or D1.
Deployment runs `scripts/generate-wrangler-config.ts --platform`, reading
build variables documented in `.env.example`. The generated
`wrangler.generated.jsonc` is ignored by Git. Resource IDs, domains and client
identifiers belong in Cloudflare Workers Builds variables, not tracked files.
Import the verified merged snapshot into its dedicated D1 database before the
first deployment; subsequent builds apply outstanding migrations. Existing
single-store Workers keep their current branches and deployment configuration.

Set runtime secrets `MUNET_CLIENT_SECRET` and the original ArcadeLink
`URL_ENCRYPTION_KEY` in Cloudflare. Do not rotate the latter during migration: it
protects existing device URLs and stored OAuth credentials. Register the beta
OAuth callback with MuNET before testing sign-in.

Koishi `baseUrl` is the deployed Worker origin (no `/api`
suffix), with the shop's `shopCode` and `integrationToken`. Binding and roster
requests use `/api/v1/shops/{shopCode}/integration/...`.

Native PRiSM clients use the App Clip identifier `moe.neri.hinatago.prism` and OAuth callback scheme `hinata-prism-auth`. The Apple association response and native authentication endpoint share these identifiers with HINATA Go.


### Player account reads and active billing

Account menus show a compact billing indicator based on the active session, scoped to the signed-in user and shop. It clears after successful checkout. Bill loads summary plus preview; Wallet and History each load their batch only when opened. Neither collection is required for device polling. Wallet currently returns holdings and up to 100 ledger entries in one SQL query; history returns up to 100 joined session/settlement rows in one query, with no per-row requests.

Web API reads bypass the response cache and retry a transport failure once for GET and checkout preview only. Device actions and financial mutations are not automatically resent. Sheet failures stay inline with a retry control. Web and Swift use the same binding polling lifecycle: while the binding UI is visible, read one status batch at a time, then wait three seconds before the next batch. Existing unbound memberships and failed reads continue polling. Binding completion stops binding polling; ordinary bill pages do not gain continuous polling. Existing device power/table polling is retained. Hidden/background pages pause reads; visibility, focus and page restoration immediately refresh, coalescing events during an in-flight read. Valid binding codes stay mounted and are reused. Transient transport/408/429/5xx failures during background refresh do not interrupt the UI; initial errors remain retryable. Device and financial writes are never replayed by polling.

Device tickets remain resolvable after card, coin, power or door attempts until their original expiry. Card sends are repeatable within a ticket. Manual and automatic coin sends share the existing atomic per-device cooldown lock; manual cooldown attempts return COIN_COOLDOWN (429), while automatic coin skips without failing the card send. IO transport/configuration failures return DEVICE_UNAVAILABLE with an actionable device message. Failed commands do not invalidate the whole ticket. The UI remains on the device screen, keeps card/coin controls available and uses the initial loading indicator while device/power information loads.

If the card was sent but automatic coin delivery fails, clients show the coin failure without navigating away or blocking another card send. Cooldown skips are not device failures.


Merchant Players requests only the batched player listing and uses its active/unpaid flags; it does not calculate venue checkout previews. The on-site page requests only live players, whose response includes identity and balance fields. Live-player queries return immediately when no sessions are active/unpaid, restrict wallet/player reads to the relevant IDs, and calculate previews with at most four concurrent players. The original pricing engine and checkout totals remain authoritative; unpaid closed sessions remain available for settlement.

### 在店计费时段与分组

在店页参考原 Flutter 管理面板，使用玩家列表与账单双栏布局，小屏上下排列。列表显示时长、应付与状态；账单按会话展示金额，展开查看实际计费时段、费用及封顶。支持按状态或进行中的方案组合分组，不重复计数。文案使用“账单”“应付”“余额”。复用 live-players 明细，不增加逐人请求；停止与结账复用既有接口。完整计算顺序见 [当前计费说明](billing-flow.md)。

在店列表的入场时间、账单中的实际开始／停止时间和封顶窗口时间使用更醒目的正文大小、半粗体和等宽数字；持续时长与规则时段保留次要层级。窄屏允许时间范围换行。

在店信息优先级调整：每位玩家的姓名与状态下方并列显示入场钟点、累计时长、应付金额，均为主要数字；日期、余额、计费项数为次要信息。账单顶部采用相同顺序，并放大会话及明细中的持续时长。

### Bot 兼容检查（2026-09-13）

Koishi 分支已修正 平台身份绑定对 onebot 平台的误拒绝，以及查人时麻将等待席位未计入总人数的问题；混合音游与麻将名单按玩家 ID 去重。插件 48 项测试与 TypeScript 构建通过，平台已有 平台身份绑定隔离与麻将名单接口测试。检查 npm 实际发布包 0.1.38，尚不包含 prism.bind 与 shopCode 路由支持，因此更新后端不能替代升级 Bot 插件。源码测试不代表实际 QQ 群、Bot 框架过滤与运行版本已验收；本次不发布 npm。新平台配置为 baseUrl=https://link-beta.neri.moe，shopCode 为店铺编号，integrationToken 为对应店铺的 Integration 令牌。

Table player controls group the title/status and occupancy count in one header, with a two-column roster including empty seats and a personal-seat marker. Full tables show a quiet status instead of a disabled join action. Shop banners remain unchanged.

麻将人数不足时统一显示“等待玩家”（Waiting for players），保留两列座位布局。

Identity identifier conversion is an explicit owner operation in React Settings. Schema migration 0030 preserves legacy identifiers; preview and apply use a fingerprint and operation ID, reject conflicts, and atomically update `player_identities` (migration 0063 removed the duplicate `shop_platform_bindings` table). See [API](api.md#店铺绑定要求与身份转换).

当前扫码/请求放大修复以 [扫码性能与请求预算](scan-performance.md) 为准：新 ticket 为 AEAD 密文且不写 D1；历史 ticket claim 描述不适用于新流程。

## 后端服务深度融合与统一包重构（2026-10-08）

在 2026-10-08 的后端深度重构中，彻底消除了历史遗留的虚拟 HTTP 请求转发与多包碎片化结构，将 `packages/server-hono`、`packages/runtime` 和 `packages/platform` 完全统一整合为单一的 **`packages/server`**（`@prism/server`）：

1. **废除虚拟 HTTP 转发，全面采用原生依赖注入 (Direct DI)**：
   - 彻底废除 `createPrismApp().fetch(new Request(...))` 的虚拟请求派发模式。
   - 店铺级路由统一挂载于 `/api/v1/shops/:shopCode/*`，通过 `tenantMiddleware` 从 D1/SQLite 解析当前店铺信息，直接组装并缓存 `PrismAppDependencies`，注入 `c.set("shop", shop)` 和 `c.set("deps", deps)`。
   - 店铺子路由（`player`, `staff`, `integration`, `devices`, `pricing`, `assets`, `cashier`, `redeem`）直接调用 `deps.*` 业务方法，消除二次 JSON 编解码和堆栈割裂。

2. **单店遗留 API 集中隔离与弃用管理 (`packages/server/src/legacy/`)**：
   - 将旧版未带 `:shopCode` 的单店 API（`/api/v1/player/*`, `/api/v1/staff/*`, `/api/v1/integration/*`, `/api/v1/setup/*`）集中收拢于 `packages/server/src/legacy/`。
   - 所有遗留路由自动附加 `X-API-Deprecated: true`、`X-API-Replacement`、`Link` 与 `Warning` 弃用标头，并提供详细的迁移文档 `packages/server/src/legacy/README.md`。
   - 遗留路由支持多级租户解析：优先检查 `X-PRiSM-Shop-Code` 标头，其次检查 `?shopCode=` 查询参数，最后回退至单店默认店铺。

3. **硬件驱动与通信协议收拢 (`packages/server/src/hardware/`)**：
   - 统一 Hinata E2EE 卡片与投币驱动（`hinata.ts`，PBKDF2/AES-GCM 加密与重试）、TTLock 云开锁执行器（`ttlock.ts`）、Home Assistant 实体动作执行器（`home-assistant.ts`）以及街机机台物理 WebSocket 协议处理器（`machine-ws.ts`）。

4. **双运行环境入口与部署配置统一**：
   - Cloudflare Worker 统一入口：`packages/server/src/worker.ts`，导出 `fetch`、`scheduled` 定时任务与 `LiveBilling` Durable Object。
   - 本地 Bun 原生入口：`packages/server/src/local-server.ts` 与 `serve.ts`，提供 `createD1DatabaseFromSqlite` 适配器与机台 WebSocket 协议升级。
   - 统一 Wrangler 配置：删除 `wrangler.platform.jsonc`，根目录唯一的 `wrangler.jsonc` 统一指向 `packages/server/src/worker.ts`。

5. **彻底删除废弃包**：
   - 物理删除 `packages/server-hono`、`packages/runtime`、`packages/platform`（清理 50,600+ 行重复/碎片代码）。
   - 全仓库 574 项单元与集成测试全部通过，TypeScript 项目引用检查 0 错误。

