# Postmortem INC-17 - Checkout API latency spike

Component: CMP-1 (Checkout API)
Runbook used: RB-01

## Root cause
The pricing client deployed a stricter timeout that the edge workers did not
handle, which raised the checkout latency of CMP-1.

## Action items
- The Pricing team patches the client timeout.
- The edge workers expose the `checkout_legacy_path` flag by default.
