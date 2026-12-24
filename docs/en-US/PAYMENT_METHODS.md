# Payment methods and receiving methods

[简体中文](../zh-CN/PAYMENT_METHODS.md) · English

## Model

GMPay Edge uses five payment layers:

1. **Rail** — a chain network, exchange, or digital wallet.
2. **Asset** — a currency with decimals and its chain identifier.
3. **Payment access** — HTTPS RPC, WSS, provider API, or inbound provider
   Webhook ingress.
4. **Payment method** — a built-in supported rail and asset combination.
5. **Receiving method** — the operator's checkout target, read-only account
   credentials, asset selection, and limits.

Payment methods are capability records and do not have an operational enable
switch. Checkout exposure comes from enabled, validated receiving methods.
Chain RPC API keys belong to payment access and are stored in the separate
encrypted credential table; exchange UID/API credentials and OKPay Shop ID
belong to a receiving method, and public exchange/wallet connections hold only
the API address and priority. Built-in exchange and wallet public connections
start enabled and cannot be disabled; editing their API address keeps them
enabled. They do not control checkout exposure and do not have chain-node
health state.

Provider API addresses belong to exchange/wallet connection configurations.
Account identifiers and read-only credentials belong to each receiving method
and are encrypted together; changing them keeps that method disabled until its
target and provider identity pass validation again. Blockchain endpoint and RPC
API-key configuration is accepted only on chain connection configurations.

Required confirmations belong to the payment method. Provider-account adapters
normally use `1`. Never use a withdrawal-enabled exchange key; GMPay Edge only
needs account identity and incoming-history access.

Fiat amounts use integer minor units, asset amounts use integer unit strings
with explicit decimals, and internal durations use milliseconds. JavaScript
floating-point money arithmetic is prohibited.

Receiving-method minimum and maximum order limits use one fixed currency: USD.
They are stored on the receiving method as USD minor-unit strings and shared by
all assets attached to that method. Orders in another fiat currency are converted
to USD with the current persisted rate before checkout exposure and allocation;
provider- or chain-specific transfer minimums remain adapter validations.

## Default catalog and workflow

A fresh installation creates every implemented rail/provider, the built-in asset
catalog, payment methods, connection templates, common local
exchange-rate records, and rate-sync settings. It does not invent receiving
addresses or provider accounts; operators create receiving methods explicitly.

1. Review the seeded asset and token contract.
2. Review the matching connection configuration and its RPC or provider API address.
3. Create a receiving method. Enter the chain address, or the exchange/wallet account identifier plus its read-only credentials.
4. Test and enable chain connection configurations as needed. Exchange and wallet public connections remain enabled; provider tests use the encrypted credentials from the receiving method without exposing them in the connections table.
5. Enable the receiving method. The server refuses enablement until the target and provider identity validate and an enabled connection configuration has passed its health check.
6. Check the public status and assets pages, create a small order, and verify detection plus Webhook delivery.

Each receiving method has one enable switch. Disabling the final ready method
immediately removes that asset/network from the public payment catalog while
leaving the system payment method intact. Re-enabling revalidates the stored target
through the current adapter. Active orders keep an immutable payment snapshot;
changing or disabling the method cannot rewrite historical payment details.

## Scan completeness and provider limits

Production scanners do not assume that one provider response contains every payment. TRON follows TronGrid `meta.fingerprint` cursors, TON Center v3 uses `limit`/`offset`, Aptos Indexer uses GraphQL offsets, Solana follows `getSignaturesForAddress.before`, and OKX Funding Bills follows the official `after=billId` cursor. Binance Pay has no page cursor, so a full 100-row response causes deterministic time-window bisection until every sub-window is complete. EVM ERC-20 log ranges are split into contiguous provider-safe block windows. Every history walk is bounded below by the order's creation time minus a 15-minute clock-skew margin (TronGrid `min_timestamp`, TON Center `start_utime`/`start_lt`, Aptos `transaction_timestamp`, Solana `blockTime`, Binance/OKX start time), so a shared address's lifetime history never enters a scan. Every paginated adapter has a bounded row and page guard; when the guard is reached the adapter returns the newest rows as a marked truncated scan instead of failing, and a repeated provider cursor still fails visibly.

The scheduled dispatcher orders active payments by `last_payment_scan_at`; it advances that value only after Cloudflare Queues accepts the complete batch. This rotates fairly through more active orders than the configured batch size and retries the same orders if enqueueing fails. Each order also stores a monotonic provider cursor after a complete successful scan. Empty or failed scans do not advance it; a truncated scan advances it only to the block the adapter fully covered (EVM), or not at all when the unscanned remainder is older than the returned rows (TRON, TON, Aptos, Solana). An EVM cursor that fell behind the log lookback or the native block window resumes at the window edge and moves to the scanned chain head. A transfer that cannot be attributed to one shared-address order is written to the audit log as `payment.scan_unattributed` (once per transfer per day) and caps the cursor at its block so a later scan re-discovers it. Previously detected unconfirmed transactions are refreshed by hash on every scan, including scans whose address discovery failed, so confirmation and reorganization checks never stall behind a provider fault. Only `network`, `authentication`, `rate_limit`, and `invalid_response` faults change a connection's health; per-order scan limits and logic errors are recorded as `payment.scan_failed` without touching it.

Within each oldest-due batch, USDT orders are enqueued first; orders of the same priority retain their existing order. Priority does not change batch membership, so other assets continue to rotate fairly. Queue delivery and completion order are not guaranteed. Each scan uses only the asset and target in that order's immutable snapshot, and adapter caches are isolated by receiving method, asset, and target. An empty USDT scan cannot suppress an ETH payment, or vice versa.

Paid and overpaid orders remain in the scan rotation for the configured `payments.reorg_monitor_ms` window (86,400,000 milliseconds, or 24 hours, by default). Confirmed transaction events are refreshed during this period. A first provider miss marks the chain event as `missing` without changing the order; recovery is silent, while a second consecutive miss records a reorganization and atomically removes the payment from the order aggregate.

### Bounded I/O and retry budget

Every adapter operation has one shared deadline: 8,000 ms by default and at most
30,000 ms. Pagination, clock synchronization, a timestamp retry, transaction
enrichment, and direct-lookup stages do not reset it. One payment method exposes
at most eight enabled connections to a scan, ordered by health, priority, and ID;
failover is sequential rather than speculative. Every provider response body is
capped at 8 MiB before it is parsed; a larger or hostile response fails the
operation instead of being buffered.

The default hard request-count bounds per adapter operation are:

| Adapter | Default maximum physical requests | Internal retry/concurrency |
| --- | ---: | --- |
| TRON scan | 2,051 | 50 pages, 1,000 rows, one Transfer-event read per transaction, at most 3 block/event requests concurrently |
| EVM token/native scan | 1,004 / 1,121 | 3,000-block log lookback, 120-block native window, at most 1,000 matching events; sequential ranges |
| EVM direct lookup | 4 | Three initial reads in parallel, one block read, all under one deadline |
| TON / Aptos scan | 50 | Sequential pages, no adapter retry |
| Solana token/native scan | 1,801 / 1,050 | At most 16 token accounts and 1,000 signatures; sequential RPC |
| Binance Pay history | 102 | 100 split windows plus at most one clock read and one timestamp retry |
| OKX funding scan / direct lookup | 52 / 1,602 | 50 pages; direct lookup has at most 32 assets; one clock retry total |
| OKPay create/query | 1 | No adapter retry |

These are request ceilings, not expected request counts; the shared deadline
normally terminates slow scans much earlier. The Payment Queue allows two
concurrent consumer invocations and two concurrent payment messages per
invocation, so at most four orders execute provider operations concurrently.
Within that bound, TRON can issue at most 12 block-enrichment requests and an EVM
scan can have at most eight HTTP/WSS operations in flight; the other adapters are
sequential per order. A payment message has one initial delivery plus at most five
platform retries before DLQ. Adapters do not retry transient failures themselves;
Binance and OKX only repeat one signed request after a timestamp error, under the
same deadline. This prevents adapter, failover, and Queue retry loops from becoming
unbounded multipliers.

## Alchemy inbound notification

Alchemy Address Activity can reduce detection delay for Ethereum, Base, BNB
Smart Chain, and Polygon. It is an optional trigger path, not an accounting
authority: GMPay Edge persists the signed notification in D1, queues only its
internal event ID, then reloads the transaction through the configured EVM RPC
adapter. Network, contract, destination, event index, amount, confirmations,
success, and canonical block state all come from that authoritative lookup
before the normal atomic payment processor runs. Scheduled payment scans remain
the recovery path when Alchemy, Queue delivery, or RPC indexing is delayed.

Configure one dedicated Alchemy webhook per network:

1. Open **Admin → Payment Settings → Payment access** and select **New push**.
   The form generates the final callback URL before anything is saved; copy it.
2. In Alchemy, create a dedicated Address Activity webhook for the matching
   network using that URL. Do not share this webhook with another application:
   reconciliation treats GMPay Edge as the sole owner and removes remote
   addresses that are not enabled receiving targets or retained order locks.
3. Enter Alchemy's Webhook ID, signing key, and Auth Token. GMPay Edge derives
   the official mainnet identifier from the selected internal network. Secrets
   are encrypted at rest and are never returned by list APIs.
4. Save in the default **Shadow** mode, enable the access method, and run **Reconcile
   addresses**. Healthy means the remote webhook exists and its type, network,
   callback URL, active state, and managed addresses all match the local source.
5. Exercise duplicate, delayed, partial, overpayment, and reorganization cases
   with low-value funds. Shadow events perform the complete signed-ingress and
   RPC verification path but do not mutate money state. Switch to **Active**
   only after comparing the results with normal scans.

Incoming signatures are calculated over the exact raw request body. A signing
key rotation automatically retains the old key as the previous verification key;
clear it after Alchemy has completed the cutover. The Auth Token is used only by
the bounded address-management API. Valid deliveries are additionally limited
per source in authoritative D1 to 600 per minute, 2 MiB per raw request, and
2,000 activities per delivery. An access method manages at most 2,000 addresses. When a
remote address list exceeds the bounded paginated read, reconciliation replaces
it with the complete authoritative local list. Disabling the access method schedules
removal of its managed addresses; the signed endpoint returns success without
accepting events while disabled. A signed Alchemy provider-error notification is
acknowledged without creating payment events and degrades source health for
operator review.

Provider event deliveries are unique by source, provider event ID, and activity
index. A committed D1 event survives Worker response completion and Queue
failure; scheduled maintenance recovers due rows and expired processing leases.
Concurrent orders sharing a receiving address are resolved by an existing
transaction owner or a unique exact remaining amount. Ambiguous transfers are
retained for operations instead of being guessed into an order. **Admin →
Webhooks → Inbound records → Payment events** lists verification status, attempts, and redacted
error codes. Operators with `webhooks:update` may manually requeue only failed,
dead, ambiguous, or explicitly recoverable ignored events; successful and
in-flight events cannot be replayed from the UI.

## Local exchange rates

Exchange-rate rows in D1 are authoritative for order quotes. USD, USDT, and
USDC use built-in 1:1 parity and are not stored as redundant snapshots. Crypto
asset rates store asset/USDT observations; fiat rates store USD/fiat
observations.

Quoting uses a direct observation of the order currency and payment asset when
one exists; USD, USDT, and USDC are interchangeable on either side, so a `USD`
order quotes `ETH` from `ETH/USDT`. Other fiat currencies bridge through USD:
the payable amount is `amount ÷ USD/fiat ÷ asset/USDT`, computed once with
exact integer arithmetic and rounded up. The order snapshot records the product
of the leg rates as raw and final rate, the sum of their basis-point
adjustments, the oldest observation time, and both sources joined with `+`. A
synchronized rate is quotable only until its `expires_at`; afterwards quoting
reports the rate as unavailable until the next successful sync or a manual
update. Catalog defaults seeded with `observed_at = 0` remain quotable until
the first synchronization replaces them.

Each rate page has its own sync settings. Crypto settings select Binance or OKX
and an automatic interval. Fiat settings select a provider
(`exchangerate.host` with its API Key, or the keyless AllRatesToday ECB
reference-rate feed), an automatic interval, and an adjustment in basis points.
AllRatesToday serves the European Central Bank reference rates (about 30
currencies) and publishes once per ECB business day; fiat rows it does not
cover keep their last rate until it expires. Its payload must declare
`base_code: "USD"` and a publication time (`time_last_update_unix`):
`observed_at` is that publication time, never the fetch time, and
`expires_at` is the publication time plus the administrator-configured
**Publication validity**. The default is a strict 24 hours (supported range
1 to 168 hours, enforced by the settings server function); values outside
the range are rejected, and a stored value outside it falls back to 24 hours.
Because the feed is daily, at the default a publication older than 24 hours
is not eligible for new payment quotes, which includes weekends and holidays:
Friday's table stops being quotable on Saturday afternoon and nothing is
quotable until Monday's publication. A longer duration restores weekend
availability at the cost of quoting older rates; the fiat rates page states
the active duration. Re-fetching an unchanged publication with unchanged
settings is a no-op: with the same adjustment and duration, the upsert only
replaces a row when the incoming publication time is newer, so `expires_at`
does not move, and a publication that has already aged past the configured
duration, or is timestamped in the future, is refused with `provider_error`
and leaves stored rows untouched.
Run now on an unchanged publication reapplies a changed adjustment (or a
changed validity duration) to its raw rate without changing `observed_at`.
Saving a shorter duration takes effect immediately and needs no provider
response: stored AllRatesToday rows are capped at publication time plus the
new duration in the same write as the setting, so a publication already past
it stops being quotable at once. `observed_at` does not change, a longer
duration waits for the next sync, and manual overrides are not capped.
exchangerate.host and the crypto providers keep their existing fetch-time
validity. The provider's terms allow commercial use of the open endpoint;
visible attribution is required only on public pages that display the rates,
not for back-end processing such as this sync
(https://allratestoday.com/terms/#attribution). Each category has an independent automatic-sync switch. The
one-minute Cron skips disabled categories and otherwise executes only when the
saved interval is due. **Run now** first saves the current settings and then
bypasses both the automatic-sync switch and due-time check.

A fresh database seeds the pairs that can be synchronized, not a fabricated
zero quote. Before the first successful observation, `raw_rate` and `rate` are
null, the admin lists render `—`, and order quoting ignores the row.

Every synchronized row stores both `raw_rate` from the provider and final
`rate`. Synchronization applies the configured basis-point adjustment with exact
decimal arithmetic before writing the final value. Both lists display “Original
rate” and “Rate”, without source or basis-point columns. Manually editing either
category changes only the final `rate`; it preserves the last provider raw value,
source, and observation time. The next successful synchronization updates both
values again. Crypto synchronization requests one batch quote per provider and
writes the results in one D1 batch; a missing pair never overwrites its previous
value and records a safe failure summary. There is no independent rate-policy or
sync-source table.

## Exchange-rate synchronization

Binance Spot and OKX Spot observations use bounded concurrency so one slow
ticker does not serialize every pair. Each crypto pair is isolated: a failed or
malformed provider response never overwrites its previous observation. Fiat
sync normalizes the provider's USD quote table and upserts valid three-letter
currency rows while preserving both raw and adjusted values.

Every refresh returns configured, updated, and failed counts. Partial failures
write one structured audit summary containing only the source, pair, and stable
error code; provider response bodies are not persisted. Successful scheduled
runs do not create per-minute audit noise, while administrator-triggered runs
are always attributed to their actor, request ID, and source IP.

## Chain networks

Chain connection configurations (“RPC nodes”) share one management model. New
RPC nodes are saved disabled. Test the node from its row action before enabling
it; enablement itself repeats the live health check and is rejected on failure.
Enabled nodes are checked again by scheduled maintenance, with current latency
and healthy/unhealthy state shown in the RPC table.

The built-in HTTPS templates are enabled at installation so scheduled health
checks can evaluate them immediately. They are not exposed to orders until a
check reports healthy and an enabled, validated receiving method selects the
corresponding payment method. Built-in WSS templates remain disabled at
priority 200. Reconciliation fills missing catalog defaults and preserves
operator-edited rows.

RPC nodes can be edited without deleting references. Leaving the API Key field
blank preserves the stored value; the explicit clear switch removes it. Changes
to the network, endpoint URL, or API Key invalidate the previous health result,
disable the node atomically, and require a new successful test before it can be
enabled. Name and priority-only changes keep the current enabled and health
state. Audit metadata records whether a credential changed but never its value.

### TRON, TRX, and TRC20

- Adapter: `tron`
- Seeded RPC: `https://api.trongrid.io`
- Receiving target: a Base58Check address beginning with `T`
- Native asset: TRX, 6 decimals
- Seeded token: USDT TRC20, 6 decimals

RPC node fields:

```json
{
  "url": "https://api.trongrid.io",
  "apiKey": "optional TronGrid API key"
}
```

The adapter reads TRX transactions and TRC20 transfers, validates destination, asset and amount, tracks block confirmations, rejects failed transactions, and identifies canonical block changes. TRC20 transfers are accepted only from the token contract seeded on the asset: the TronGrid history query carries `contract_address`, every row's `token_info.address` and every Transfer event's contract are compared with that address, and the asset code comes from the configuration, never from the provider's token symbol, so a look-alike token that only shares the `USDT` symbol is ignored. Each TRC20 transfer is identified by its real Transfer event index (one event read per transaction), so two same-token transfers in one transaction stay distinct and hash refreshes resolve the same event. Confirmations count from the solidified head (`/walletsolidity/getnowblock`); a payer-submitted TRC20 hash additionally requires `receipt.result = SUCCESS`. Each observed transfer resolves the `blockID` at its own block height (deduplicated per scan), rather than using the moving chain-head hash, so confirmation growth cannot be mistaken for a reorganization. The API key belongs to the RPC node, not the global runtime settings.

### Ethereum, Base, BNB Smart Chain, and Polygon

- Adapter: `evm`
- Receiving target: a 20-byte `0x` address
- Supported native assets: ETH, BNB, and MATIC as seeded
- Supported tokens: seeded USDT/USDC contracts

Configure one JSON-RPC connection configuration for each network. The runtime constructs the adapter from the selected asset, seeded contract/decimals, network code, and healthy enabled endpoint.

```json
{
  "url": "https://your-network-rpc.example",
  "apiKey": "optional provider key"
}
```

The shared EVM adapter scans native transfers and ERC20/BEP20 `Transfer` logs. A payer-submitted transaction hash is resolved against the payment method's configured token contract, receiving address, and optional log index instead of trusting the receipt's first `Transfer` event; native payments ignore unrelated token logs. Verify every token contract and decimal value against the issuer before production use. Built-in HTTPS templates start enabled for health evaluation but remain unavailable to orders until they are healthy and an enabled, validated receiving method exists. EVM connections also support secure `wss://` JSON-RPC. WSS templates start disabled at priority 200; when enabled, the selected WSS subscription runs concurrently with the authoritative HTTP poll. A rejected or dropped subscription records WSS health without discarding the HTTP result, and the next bounded queue scan reconnects from the persisted cursor. A pushed log is accepted only when the fetched transaction receipt carries the identical log for the configured token contract. WSS endpoints do not receive the bearer API key header; embed a provider key in the `wss://` URL as the provider documents. Native ETH/BNB/MATIC transfers need one full block read per block, so polling covers only the most recent 120 blocks per scan and resumes from the persisted cursor; a scan that falls behind that window skips the gap, and native payments outside it are recovered through payer-submitted hashes, Alchemy notifications, or WSS rather than polling.

### TON

- Adapter: `ton`
- Default API: `https://toncenter.com/api/v3`
- Receiving target: an `EQ…` or `UQ…` user-friendly address
- Native asset: GRAM, 9 decimals
- Seeded token: Jetton USDT

Configure the TON Center v3 endpoint and optional API key on the RPC node. Native inbound messages and Jetton transfers are normalized separately. Raw `workchain:hex` and user-friendly (bounceable or not) addresses are normalized to one canonical form before comparison, so the seeded Jetton master and the operator's `EQ…`/`UQ…` target match the raw addresses toncenter returns. Execution success is read from toncenter's own fields — `transaction_aborted` for Jetton transfers, `description.aborted`, `compute_ph.success`, `action.success`, and `in_msg.bounced` for native transfers — and a missing attestation fails closed. Confirm the Jetton master stored on the asset, and the live v3 response shape, before enabling the channel.

### Aptos

- Adapter: `aptos`
- Default indexer: `https://api.mainnet.aptoslabs.com/v1/graphql`
- Receiving target: a `0x` account address up to 64 hexadecimal digits
- Seeded native asset: APT, 8 decimals
- Seeded tokens: USDT and USDC fungible-asset types

The RPC node URL is used as the GraphQL indexer endpoint. The adapter scans successful fungible-asset activities, treats the transaction version as the transaction lookup identifier, and uses the Indexer's stable `event_index` for chain-event idempotency. Query result positions are never used as payment identity. Confirm the asset type and decimals before production use.

### Solana

- Adapter: `solana`
- Default RPC: `https://api.mainnet-beta.solana.com`
- Receiving target: a Base58 wallet address
- Seeded native asset: SOL, 9 decimals
- Seeded tokens: SPL USDT and USDC mints

The adapter discovers token accounts owned by the receiving wallet, scans signatures, parses SPL transfers, and requires finalized commitment by default. Production traffic should use a dedicated RPC provider; the built-in HTTPS template starts enabled for evaluation but does not expose Solana at checkout without a healthy connection and an enabled receiving method.

### Nano

- Adapter: `nano`
- Default RPC: none; add an HTTPS RPC connection to a Nano node you run or trust
- Receiving target: a `nano_` (or legacy `xrb_`) account; the Blake2b checksum is verified and the address is stored in its `nano_` form
- Seeded native asset: XNO, 30 decimals (1 XNO = 10^30 raw)
- Seeded tokens: none

The rail is inert until an operator adds a connection and a receiving method, and no XNO rate snapshot is seeded, so XNO checkout also needs an XNO/USDT row on the crypto rates page; without one the order is refused with `exchange_rate_not_found`. The adapter reads the receiving account's `receivable` blocks and its `account_history` (raw, bounded below by the order's creation time), then loads every candidate with `blocks_info`. Only a state `send` block whose `link_as_account` is the order's account counts; its amount in raw is the payment amount, and it is confirmed once the node reports `confirmed: true`. The send block hash is the transaction identity whether or not the merchant wallet has already received it, so the unique chain-event and order-payment indexes reject the same block for a second order after a restart. Nano has no reorganizations and no tokens; the adapter never signs or holds a key.

## Exchanges and digital wallets

### Binance

- Adapter: `exchange`
- Provider/network code: `binance`
- Receiving target: the numeric Binance account UID
- Supported assets: USDT and USDC

The connection configuration stores the API address. Each receiving method stores:

```json
{
  "apiKey": "read-only API key",
  "secretKey": "API secret",
  "receiverUid": "numeric Binance UID"
}
```

The default API address is `https://api-gcp.binance.com`. Before enablement, the adapter verifies access to the exact signed Pay-history endpoint used by detection. Binance does not expose the receiver UID through an unrelated Spot-account probe, so GMPay Edge validates the numeric configured UID and accepts only Pay-history rows whose `receiverInfo.binanceId` and asset match that receiving method. A direct lookup of a Pay transaction that GMPay Edge has already observed walks only one lookback window on either side of that observation; only an unknown identifier falls back to the provider's full 90-day retention. Restrict the key by IP and grant only the Pay-history read permission; the adapter never performs trades or withdrawals.

### OKX

- Adapter: `exchange`
- Provider/network code: `okx`
- Receiving target: the numeric OKX account UID
- Supported assets: USDT and USDC

The connection configuration stores the API address. Each receiving method stores:

```json
{
  "apiKey": "read-only API key",
  "secretKey": "API secret",
  "passphrase": "API passphrase",
  "accountUid": "numeric account UID"
}
```

The default API address is `https://www.okx.com`. The signed account response must match `accountUid`. Only positive funding bills for the requested asset are accepted. Use a read-only key, disable withdrawal permission, and apply provider-side IP restrictions.

Use the regional API domain assigned to the account when it differs from the global default (for example `us.okx.com` or `eea.okx.com`).

### OKPay

- Adapter: `wallet`
- Provider/network code: `okpay`
- Receiving target: the shop ID
- Supported assets: USDT and TRX

The connection configuration stores the API address. Each receiving method stores:

```json
{
  "shopId": "shop identifier",
  "apiKey": "shop signing API key"
}
```

The default API address is `https://api.okaypay.me/shop`. GMPay Edge creates a hosted payment URL, stores the provider order ID, validates signed callbacks, and also polls transfer status. If the provider does not return a hosted payment, GMPay Edge rolls back the payment selection—and a merchant order created by the same request—so the external order ID can be retried, and answers with `provider_unavailable` (`10003`). The public callback is `/api/providers/okpay/notify`. The callback does not trust order status, amount, asset, shop identity, or signature supplied by the client without adapter validation.

Built-in connection templates without verified credentials remain disabled. Configure any required API key, run the live health check, and only then enable an operational receiving method. Seeded support metadata is not evidence that a deployment is ready to accept funds.

## Address locks and late payments

Receiving-method amount locks also have a reuse quarantine. Completing, cancelling,
or expiring an order releases its active reservation, but the same target, asset,
and expected asset-unit amount cannot be assigned again until the original expiry plus
the configured reorganization-monitoring window. This prevents a delayed payment
for an old order from being attributed to a newer order that reused the same amount.
Changing the monitoring window affects newly allocated orders; immutable order
snapshots and existing lock deadlines are not rewritten.

An order whose payments already cover the full amount (`confirming`) is never
expired; it settles when the required confirmations arrive or returns to
`pending` after a reorganization. Confirmation updates of a payment that is
already attributed to an expired or cancelled order bypass the late-payment
policy: the order completes when the payment confirms, and otherwise keeps its
terminal status while the payment rows and balance follow the chain. Late
transfers held for review are stored as `pending_review` and stay outside the
order balance until an administrator accepts them; rejection leaves the balance
unchanged. Confirmation growth on an already confirmed payment only refreshes
the stored confirmations and never emits another order event or rewrites
`paid_at`.

A concurrent selection that loses the order-version race is reported as
`order_conflict` and is not retried as an amount collision.

## Payer-initiated review

When scheduled detection is delayed, the payer can choose **Paid but not confirmed?** in checkout and submit the provider transaction identifier. The server does not trust this claim: it loads the transaction from the configured adapter, verifies the order's receiving target, network, and asset, and only then sends the normalized event through the normal idempotent accounting path. Submissions are limited to five attempts per order and client address per minute by the D1 rate limiter.

## Restoring defaults

If an existing installation predates a newly added default, run **Admin → Operations → Reset payment defaults**. The operation uses insert-if-missing semantics, restores missing rails, assets, connection templates, payment methods, rates, and sync settings without re-enabling or overwriting operator configuration. It is safe to run repeatedly.

## Secrets and logs

Exchange and wallet credentials are encrypted with their receiving method; provider API addresses and chain RPC API keys live in connection configuration, the latter in the separate encrypted credential table. API responses and audit logs never expose provider secrets, signing keys, or Webhook secrets. Wallet private keys and seed phrases are not accepted by any adapter.

## Production verification checklist

- Confirm network, token contract/mint/master/type, and decimals from the issuer.
- Confirm the receiving target belongs to the deployment operator.
- Use read-only provider credentials and IP allowlists.
- Run the adapter health check and a low-value live payment.
- Verify pending, confirmation, paid, underpaid, overpaid, expiry, late-arrival, and reorganization behavior.
- Verify Webhook signature validation, retry, and duplicate-event handling.
- Review audit logs after every configuration change.

## Live platform validation

The automated quality gates use sanitized fixtures and never require network credentials, external accounts, or live funds. The chain, exchange, wallet, and Telegram smoke suites are retained as manually inspectable assets but are unconditionally skipped; environment variables cannot enable them. Production validation remains an explicit operator-run acceptance activity and is not reported as automated evidence.
