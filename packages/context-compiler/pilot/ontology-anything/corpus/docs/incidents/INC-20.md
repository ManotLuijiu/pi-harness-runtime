# INC-20 - Checkout API platform errors

Severity: sev3
Component: CMP-2 (Checkout API)
Team: Platform
Runbook: RB-02 - Checkout API platform runbook

## Summary
Checkout requests failed with platform edge worker errors. This incident is
about CMP-2, the platform checkout component, and not about CMP-1.

## Workaround
The documented workaround is to restart the platform edge workers and drain the
stuck connections.
