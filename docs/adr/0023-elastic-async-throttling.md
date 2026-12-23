# ADR 0023: Elastic async limit throttling

- **Status:** Accepted
- **Date:** 2026-12-23
- **Issue:** #341
- **Amends:** ADR 0006 (decision 5), ADR 0010 (decision 14)

## Context

With elastic limits on, an org can enqueue async Apex above its standard daily
limit. Salesforce runs those jobs at a throttled rate. ADR 0006 used the
elastic limit as the daily limit. An org with its standard limit spent showed
50% and Healthy while its Queueable chains slowed down.

## Decision

1. The elastic limit applies only when it is above the standard limit.
   `AsyncCapacityEvaluator.effectiveDailyLimit` holds the rule. `StepGovernor`
   calls it.
2. A new status, **Throttled**: daily used ≥ standard limit, and the elastic
   percent is below the critical threshold. Rank: Critical, Throttled,
   Degraded, Unknown, Healthy.
3. Throttled does not set `chainAtRisk`. The enqueue works. The handoff is slow.
4. The percent stays relative to the elastic limit, because the enqueue fails
   there. The envelope adds `standardLimit` and `standardPercent`.
5. A metric that is Healthy on the elastic limit is **Degraded** when its
   `standardPercent` is at or above the warn threshold. An operator sees the
   throttling before it starts.
6. A new control, `Auto_Brake_On_Throttle__c`, parks new starts on Throttled
   and Critical. It is off by default and does not need
   `Auto_Brake_On_Capacity__c`, which still brakes on Critical only.
7. `StepGovernor` still compares use with the effective limit, not with the
   standard limit. A yield costs one more execution. Above the standard limit,
   it adds a job to the throttled queue.

## Consequences

- An org with no elastic limit sees no change.
- An org with an elastic limit can see Degraded where it saw Healthy.
- The daily count is a rolling 24 hour count. With the new control on, starts
  can stay parked for hours.
- The Salesforce behavior comes from third-party posts and extracts of the
  Apex Developer Guide. #341 lists what to confirm in an org. If the elastic
  `OrgLimits` value is only the added capacity, the rule in decision 1 gives
  the standard limit and the panel shows Critical too early, not too late.

## Rejected Options

- Show the percent of the standard limit only: 150% does not tell how near the
  enqueue failure is.
- Brake on Throttled with the existing checkbox: orgs that set it for Critical
  would park starts while their elastic capacity is free.
- Estimate the delay of a throttled job: Salesforce does not publish the rate.
