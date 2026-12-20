# INC-17 - Checkout API latency spike

Severity: sev2
Component: CMP-1 (Checkout API)
Team: Payments
Runbook: RB-01 - Checkout API degradation runbook

## Summary
Between 02:10 and 02:40 UTC the Checkout API p99 latency rose above 3 s for
checkout requests that used the new pricing client.

## Impact
About 18 percent of the checkout attempts failed during that window.

## Workaround
The documented workaround is to shift the checkout traffic to the legacy
checkout path by enabling the `checkout_legacy_path` flag on the edge workers.
