# Async Apex Capacity

Issue #129. The engine runs each instance as a chain of Queueable jobs.
`WorkflowOrchestrator` enqueues the next hop before it stops. When the org has
no async Apex capacity, `System.enqueueJob()` throws. The chain stops and the
instance becomes an orphan. This panel shows the capacity that is left, before
the chain stops. It is read-only. It sends no alert.

## Where To Find It

Workflow Dashboard → **System Doctor** → **Async Apex Capacity**. The panel
reads on open and on **Refresh Status**.

```mermaid
flowchart LR
    LWC[asyncCapacityPanel] --> CTL[WorkflowAsyncCapacityController]
    CTL --> SVC[WorkflowAsyncCapacityService]
    SVC -->|0 SOQL| OL[System.OrgLimits]
    SVC -->|1 SOQL| AJ[(AsyncApexJob)]
    SVC -->|0 SOQL| CFG[Revenant_Config__mdt]
    SVC --> EV[AsyncCapacityEvaluator]
```

## Metrics And Org Values

Two metrics have a status. Both gate the Queueable chain.

| Panel metric                          | Used / limit                                                                                                         | Where an admin sees it                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Daily async Apex executions           | `System.OrgLimits` key `DailyAsyncApexExecutions`                                                                    | REST resource `/services/data/vXX.X/limits`, key `DailyAsyncApexExecutions`. CLI: `sf org list limits`. |
| Pending executions vs executions left | Executions that the charged `Holding`, `Queued`, `Processing` and `Preparing` jobs need / (daily limit − daily used) | **Setup → Apex Jobs** (filter on the status) and the daily value above.                                 |

The panel also shows these counts. They have no status:

| Count                                   | Source                                        | Where an admin sees it       |
| --------------------------------------- | --------------------------------------------- | ---------------------------- |
| Flex queue (Holding) n / 100            | `AsyncApexJob` rows in `Holding`              | **Setup → Apex Flex Queue**. |
| Queued, Processing, Preparing and Total | Charged `AsyncApexJob` rows in these statuses | **Setup → Apex Jobs**.       |

- No Setup page shows the daily count. Use the REST `/limits` resource or
  `sf org list limits`.
- The daily value is a rolling 24 hour count. The default limit is 250,000 or
  200 × the number of user licenses, whichever is larger.
- When the elastic limit (`DailyAsyncApexElasticExecutions`) is above the
  standard limit, the panel uses it as the daily limit. The row also shows the
  standard limit and its percent. `StepGovernor` uses the same rule. See
  [Elastic Limits](#elastic-limits).
- `Limits.getAsyncCalls()` and `Limits.getLimitAsyncCalls()` are "reserved
  for future use". They do not give the daily org count. The panel uses
  `System.OrgLimits` for this reason. `OrgLimits` costs no SOQL.
- The flex queue holds a maximum of 100 batch jobs in `Holding`. Queueable
  jobs do not go into the flex queue. A full flex queue stops new batch jobs,
  not the Queueable chain. Thus the flex queue has no status.
- Queueable jobs in `Queued` have no queue limit. A maximum of 5 batch jobs
  can be `Queued` or `Processing`. Thus the panel compares the executions
  that the pending jobs need with the daily executions that are left. A value
  near 100% tells you that the backlog can use all capacity that is left.
- Charged jobs: the read gets only the job types that the daily limit
  charges: `BatchApex`, `Future`, `Queueable` and `ScheduledApex`. Test runs
  (`TestRequest`, `TestWorker`) and `SharingRecalculation` rows do not use
  the daily limit. A `BatchApexWorker` row is one chunk of a `BatchApex` job,
  and the job row counts that chunk. The job counts on the panel also use
  charged jobs only, so they can be less than **Setup → Apex Jobs**. Source:
  Salesforce "Execution Governors and Limits", maximum number of asynchronous
  Apex method executions.
- Pending executions: a non-batch job counts 1 before it starts and 0 in
  `Processing`, because the daily count already has it. A batch job
  (`BatchApex`) counts 1 for each chunk that is left (`TotalJobItems` −
  `JobItemsProcessed`), plus 1 for finish. In `Processing`, the daily count
  already has the current chunk: max(chunks left − 1, 0) + 1.
- A `ScheduledApex` row stays `Queued` until the schedule is deleted. It
  counts 1, whatever its next fire time or repeat rate.
- The pending executions are a lower bound in two cases:
  - A batch job did not start or is in `Preparing`. Its `TotalJobItems` is 0,
    so its chunk count is not known. It counts 1. The panel shows how many
    batch jobs have no size.
  - The read counts max 2,000 jobs. When more jobs are pending, the panel
    says so. Batch jobs with the most chunks are read first.
- For a lower bound, the panel shows the percent as "≥ n%". When the lower
  bound is below the critical threshold, the status is **Unknown**, because
  the real value can be Critical. When the lower bound is at or above the
  critical threshold, the status is **Critical**.
- The panel counts a batch job in `Preparing` (its start method is running).
  Its `TotalJobItems` is 0, so it is an unsized batch and the value is a lower
  bound. In `Processing`, start is done, so a batch job with `TotalJobItems`
  0 has no chunks. It is not unsized.
- A batch job in `Processing` between two chunks counts 1 less than it
  needs. A batch job in `Processing` while its finish method runs counts 1
  more. A maximum of 5 batch jobs can be in `Processing`, so the error is max
  5 executions.

## Status

Percent = used / limit × 100, rounded half up to 2 places. The status uses
the percent that the panel shows.

| Status        | Rule                                                                                      | What to do                                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Healthy**   | percent < warn                                                                            | No action is necessary.                                                                                                                                |
| **Degraded**  | warn ≤ percent < crit                                                                     | Find the jobs that use async capacity (**Setup → Apex Jobs**). Start fewer new instances. Move batch work to a later time.                             |
| **Throttled** | Daily used ≥ standard limit, and the elastic percent < crit                               | The org runs on its elastic capacity. Start fewer new instances. Move batch work to a later time. To park new starts, set `Auto_Brake_On_Throttle__c`. |
| **Critical**  | percent ≥ crit                                                                            | Pause definitions that are not critical. Stop or move batch jobs. When capacity is normal again, look for orphaned instances.                          |
| **Unknown**   | No limit, a limit of 0 or less, a failed `AsyncApexJob` read, or a lower bound below crit | Capacity data is not available. Examine the org limits (`sf org list limits`) and **Setup → Apex Jobs**. Unknown is not Healthy.                       |

- When no daily executions are left, the pending executions metric is Unknown. The
  daily metric is then Critical.
- The overall status is the worst metric. Rank: Critical, Throttled, Degraded,
  Unknown, Healthy.
- When one or more metrics are **Critical**, the panel shows a red **Chain
  handoff at risk** alert.
- When the `OrgLimits` read fails, the panel shows "Async Apex capacity is
  not available" and the error.
- Orphaned instances: the watchdog reclaims them (see
  [watchdog-liveness.md](watchdog-liveness.md)). To pause a definition, use
  **Pause** on the dashboard.

## Elastic Limits

Issue #341. With elastic limits on, an org can enqueue async Apex jobs above its
standard daily limit, up to the elastic limit. Salesforce runs the jobs above the
standard limit at a throttled rate. The enqueue works, but each handoff of a
workflow can wait longer. Above the elastic limit, the enqueue fails.

Example with a standard limit of 250,000, an elastic limit of 500,000 and the
default thresholds:

| Daily used | Percent | Percent of standard | Status        |
| ---------- | ------- | ------------------- | ------------- |
| 150,000    | 30%     | 60%                 | **Healthy**   |
| 200,000    | 40%     | 80%                 | **Degraded**  |
| 250,000    | 50%     | 100%                | **Throttled** |
| 475,000    | 95%     | 190%                | **Critical**  |

- Degraded: a metric that is below warn on the elastic limit is Degraded when it
  is at or above warn on the standard limit. The pending executions metric uses
  the standard executions that are left. Throttling is near.
- Throttled is not **Chain handoff at risk**. The panel shows a separate notice.
- To turn on elastic limits, an admin goes to **Setup → Apex Settings** and
  selects **Use elastic limits for asynchronous Apex jobs**. Revenant does not
  change this setting.
- A beta report says that sandboxes and other non-production orgs get no more
  capacity. The elastic limit is then equal to the standard limit, and the panel
  uses the standard limit.
- `ctx.shouldYield()` compares use with the elastic limit, not with the standard
  limit. A yield costs one more execution, so it does not help a throttled org.
- These rules come from third-party posts and extracts of the Apex Developer
  Guide. Issue #341 lists what to confirm in an org.

See [ADR 0023](adr/0023-elastic-async-throttling.md).

## Configure

`Revenant_Config__mdt` record `Default`, field `Async_Capacity_Thresholds__c`
(Text). Format: `warn,crit` in percent. Example: `80,95`. The thresholds
apply to all metrics.

- Rule: 0 < warn < crit ≤ 100. You can use decimals (`70.5,90`).
- Blank: the panel uses `80,95`.
- Text that is not valid: the panel uses `80,95` and shows a red note.
- No deploy is necessary. The next read uses the new value.

## Cost

- 1 SOQL for the read: one `AsyncApexJob` row query (`Status`, `JobType`,
  `TotalJobItems`, `JobItemsProcessed`) on the charged job types, max 2,001
  query rows. A grouped `SUM()` costs one query row for each job with no cap,
  so the read counts the rows itself. A test measures the SOQL and the query rows.
- `System.OrgLimits.getMap()` and `Revenant_Config__mdt.getInstance()`: no
  SOQL.
- No DML. No event. No job. The read writes no audit record.
- `WorkflowOrchestrator` and the classes that call `System.enqueueJob()` do
  not call the read. A test examines their source.
- The global admission brake (#136) calls the read through
  `WorkflowAsyncCapacityService.currentStatus()` when `Auto_Brake_On_Capacity__c`
  or `Auto_Brake_On_Throttle__c` is on: at a new start, at the first hop of a start that waits, and in the
  watchdog sweep. It calls it one time for each transaction. An in-flight
  instance does not call it.
- The view gate (`WorkflowDashboardSupport.checkAuthorization`) can add its
  own SOQL. That cost is the same for all panels.

## Limits

- The panel is a snapshot. It does not alert. Alerts are #127.
- The panel does not throttle starts. To park new starts while the status is
  Critical, set `Auto_Brake_On_Capacity__c`. To park them while the status is
  Throttled or Critical, set `Auto_Brake_On_Throttle__c`. See
  [global-admission-brake.md](global-admission-brake.md). Per-definition
  throttling is #91 and #28.
- A burst can change the status from Degraded to Critical in minutes. Click
  **Refresh Status** to see the new values.
