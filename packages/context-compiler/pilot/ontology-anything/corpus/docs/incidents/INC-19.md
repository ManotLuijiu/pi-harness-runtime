# INC-19 - Notification Relay delivery lag

Severity: sev2
Component: CMP-4 (Notification Relay)
Team: Messaging
Runbook: RB-04 - Notification Relay failover runbook

## Summary
Notification delivery fell behind by up to eleven minutes during the campaign
peak, because the relay exhausted its delivery quota.

## Workaround
The documented workaround is to fail over to the secondary relay region while
the primary region recovers.
