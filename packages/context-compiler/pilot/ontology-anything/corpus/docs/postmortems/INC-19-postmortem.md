# Postmortem INC-19 - Notification Relay delivery lag

Component: CMP-4 (Notification Relay)
Runbook used: RB-04

## Root cause
The relay exhausted its delivery quota during the campaign peak.

## Action items
- The Messaging team raises the delivery quota.
- The secondary relay region stays warm.
