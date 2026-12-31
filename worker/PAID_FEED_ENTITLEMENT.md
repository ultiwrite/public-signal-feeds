# Monthly Public Signals access
The existing paid checkout record remains the local admission receipt and stream-scope authority; a one-time, paid Stripe Checkout Session does not establish continuing access to a monthly feed. The live webhook is subscribed to invoice.paid but prior Worker code ignores it. An invoice event alone is not a refund/dispute proof. The existing endpoint is unchanged.
 
The two monthly SKUs must additionally read the live Stripe checkout, subscription pinned to its exact monthly price, latest invoice's single matching service interval, invoice payment, and charge. The read chain validates the already-owned checkout and exact scope. Only a currently paid, unreversed billed period delivers. Cancel-at-period-end remains eligible while active and paid; cancellation, lapsed/failed renewal, refunded or disputed charge, unsupported contract, and cross-price substitution do not. Upstream failures/missing evidence deny downloads with a retryable 503; existing one-time and institutional orders remain unchanged. The first-delivery D1 write remains after construction and the existing local revocation recheck. No renewal revenue is inferred from granting access.

## Release precondition
Provision a **restricted LIVE read-only Stripe API key** for Checkout Sessions, Subscriptions, Invoices, Invoice Payments (invoice read access), PaymentIntents and Charges, including required expanded objects; no write permissions or general secret key. Store it as the existing Worker's secret binding `STRIPE_FEED_READ_KEY` through the authorized Cloudflare/Stripe secret channels, never in source, chat or logs. No provider requests on public routes or one-time purchases, no subscription create/update/refund/charge, no D1 migration or new personal information stored.
 
Before release validate the restricted read permission using provider-supported read-only operations for exact existing product resources; confirm the pinned 2025-06-30.basil shape via official test-mode fixtures/accounts or provider-confirmed read-only witness as permitted, not a new live charge. If permission/shape remains unverified, keep candidate unshipped rather than activate a known-503 paid path. Current subscription payment links and exact prices were verified separately; no positive paid session was observed. 
Sources:
- https://docs.stripe.com/api/invoice-payment/object?api-version=2025-06-30.basil
- https://docs.stripe.com/api/invoices/object?api-version=2025-06-30.basil
- https://docs.stripe.com/api/invoice-line-item/object?api-version=2025-06-30.basil
- https://docs.stripe.com/changelog/basil/2025-03-31/deprecate-subscription-current-period-start-and-end
