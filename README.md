# Revenant: Durable Workflow Engine for Salesforce

Revenant is a native, database-backed durable execution engine for Salesforce Apex, inspired by Temporal and DBOS. By orchestrating native platform features—Queueable Apex, Platform Events, Transaction Finalizers, and Apex Cursors—Revenant allows developers to build complex, reliable, and resumable state machines that survive transaction failures, governor limit exhaustion, and platform limits.

<img width="3726" height="1832" alt="Screenshot 2026-06-24 100608" src="https://github.com/user-attachments/assets/6056cf52-6918-45bc-bf20-03590460aa7d" />

> **New to Revenant?** Run your first durable workflow in less than 10 minutes: see the **[Quickstart](docs/quickstart.md)**.

> **Upgrading from an earlier build?** The public API was reshaped around request objects, `StepContext` accessor sub-objects (`ctx.signals()`, `ctx.events()`, `ctx.captures()`, …), and a fluent `StepResult` builder. See **[MIGRATION.md](MIGRATION.md)** for the full list of breaking changes and old→new mappings.

---

## Key Features

### Core Orchestration

- **Resumable Execution (Yielding)**: Long-running processing loops or query pagination steps can call `shouldYield()` to monitor governor limits. If limits are exceeded, the step checkpoints its state to custom objects and resumes execution transparently in a fresh asynchronous transaction.
- **Cooperative Cancellation**: A long loop calls `ctx.isCancellationRequested()` every N iterations. It is `true` when the instance or an ancestor is `Cancelled` or `Cancelling`. The loop returns, and the engine ends the step as `Cancelled` with no `Completed` row. The engine does not compensate the stopped step. Cost: 1 SOQL for each check at most, 0 DML, with a cache. Limit: a cancel from another transaction waits for the row lock of the running step. So today the check does not see it during the run (see ADR 0017). See [docs/cooperative-cancellation.md](docs/cooperative-cancellation.md) and [ADR 0017](docs/adr/0017-cooperative-cancellation.md).
- **Scatter-Gather (Parallel Processing)**: Split execution flow across multiple parallel branches and rejoin their output payloads before moving to subsequent steps. See [ParallelSagaFanoutWorkflowExample](examples/main/default/classes/ParallelSagaFanoutWorkflowExample.cls).
- **Continue-As-New (Perpetual Loops)**: Execute perpetual poller tasks or long-lived daemons. A step can request a transition to a new successor run linked via `Previous_Instance__c` to prevent storage footprint explosion and clear heap and debug log limits. The successor's `StepContext.previousRunAt` carries the engine-set timestamp of when the predecessor completed, so incremental polling workflows can query only records modified since the last run without any manual timestamp bookkeeping. See [docs/incremental-polling.md](docs/incremental-polling.md) and [IncrementalSyncWorkflowExample](examples/main/default/classes/IncrementalSyncWorkflowExample.cls).
- **Continue-As-New Chain View**: `WorkflowChainRead.getChain(instanceId)` or `getChain(correlationKey)` gives all generations of a chain, newest first. Each row has the generation number, status, start and end time, and outcome. It uses a cursor for the next page. It gives the total count. Max 5 SOQL, no DML. The dashboard shows the list in the detail pane. Click a row to open the step timeline of that generation. See [docs/continue-as-new-chain.md](docs/continue-as-new-chain.md).

### Fault Tolerance & Safety

- **Distributed Transaction Rollbacks (Sagas)**: Steps implementing [CompensatableStep](force-app/main/default/classes/CompensatableStep.cls) register on a LIFO rollback stack upon successful forward completion. If a forward step fails permanently, the engine automatically executes their `compensate` methods in reverse order.
- **Recoverable Rollbacks (Rollback Incomplete)**: If a `compensate()` step itself exhausts its `RetryPolicy` or throws mid-rollback, the engine preserves the remaining LIFO stack intact and parks the saga in a distinguishable, operator-visible **`CompensationFailed`** ("Rollback Incomplete") state instead of silently abandoning the deeper compensations. The dashboard surfaces exactly how many forward effects are still un-reversed and offers a **Resume Rollback** action that replays the remaining stack from the stalled point — idempotently, append-only, and without ever re-running a successful compensation or a forward step. See [SagaStalledRollbackExample](examples/main/default/classes/SagaStalledRollbackExample.cls).
- **Definition Change Detection**: At start, the engine records a fingerprint of the definition `getSteps()` list. Before each forward hop, it compares that fingerprint with the live definition. When the step list of a plain `WorkflowDefinition` changes, the engine parks the instance in `DefinitionChanged` and runs no step against the new list. The dashboard shows the stored and live step lists and a **Release** action. The engine does not park `VersionedWorkflow` instances. See [docs/definition-change-detection.md](docs/definition-change-detection.md).
- **Per-Instance Hold**: An operator can hold one instance with `WorkflowInstanceHold.hold(instanceId, reason)`. The instance stops at its next step boundary in the `Held` status. If a step runs when you hold the instance, the step finishes. Other instances of the definition continue. `WorkflowInstanceHold.release(instanceId)` continues the instance from the same step. The dashboard shows the reason and the held-since time. It has **Hold** and **Release Hold** actions. See [docs/instance-hold.md](docs/instance-hold.md) and [ADR 0007](docs/adr/0007-per-instance-hold.md).
- **Auto-Retry Thrown Exceptions (`AutoRetryConfigurable`)**: Opt-in. A step or a definition implements [AutoRetryConfigurable](force-app/main/default/classes/AutoRetryConfigurable.cls) and returns a `RetryPolicy`. When `execute()` throws a catchable exception, the engine undoes the step DML and retries the step with backoff. The saga compensates only when all attempts fail. A returned `fail()` or `retry()` has priority. A row-lock error, `LimitException` and a timeout fallback run keep their current behavior. A `CalloutStep` keeps its DML, so make it safe to run again. The policy does not apply to `compensate()`. See [AutoRetryWorkflowExample](examples/main/default/classes/AutoRetryWorkflowExample.cls) and [ADR 0001](docs/adr/0001-auto-retry-thrown-step-errors.md).
- **Watchdog Step Timeouts**: Steps can declare custom execution timeouts. A single global watchdog poller ([WorkflowWatchdog](force-app/main/default/classes/WorkflowWatchdog.cls)) sweeps the database for any timed-out steps or suspended instances, failing or resuming them cleanly without hitting Salesforce's 100 concurrent scheduled jobs limit.
- **Large Payload Offloading**: When input, output, or state serialization strings exceed 100,000 characters (approaching the 131,072-character long text area limit), the engine transparently offloads the payload to `ContentVersion` files and links them to the parent instance.
- **Operator Retry Policy (`Workflow_Retry_Config__mdt`)**: An operator changes the retry interval, backoff and attempt cap of a workflow or a step in Setup. No deploy is necessary. The next retry outcome uses the change. A step record has priority over a definition record (blank step name). The record applies when the step has no author policy, for example `StepResult.retry(RetryPolicy.fromConfig())`. A record with `Override_Author_Policy__c` checked has priority over an author policy and over a record without override. With no record, the behavior does not change. The engine reads the record with `getAll()` (no SOQL) and changes no old step row. See [docs/retry-config.md](docs/retry-config.md) and [RetryConfigWorkflowExample](examples/main/default/classes/RetryConfigWorkflowExample.cls).
- **Payload Codec (Encryption at Rest)**: Register a `PayloadCodec` in `Revenant_Config__mdt.Payload_Codec__c`. The engine encodes workflow input, step output, step state and signal payloads before it stores them. This includes offloaded `ContentVersion` files. The engine decodes the payloads after it reads them. Control data (status, keys, markers) stays plaintext, so dedup, idempotency and saga rollback do not change. Blank selects the identity codec: stored bytes do not change. It works without Shield. A read API returns a placeholder when the user cannot read the instance ([ADR 0020](docs/adr/0020-read-api-record-access.md)). See [docs/payload-codec.md](docs/payload-codec.md).
- **Archive Before Purge (opt-in)**: `ArchiveWorkflow` copies old terminal instances and their step timeline to cold storage, then purges them. With archival on, `CleanupWorkflow` also archives first.
  - The sink is pluggable (`WorkflowArchiveSink`): `BigObjectArchiveSink` (default), `CsvArchiveSink`, or your own (for example S3).
  - A sink error stops the batch before any delete.
  - Read archived history with `WorkflowArchive.getArchivedHistory(instanceId)` or `findArchivedHistory(correlationKey)`. See [docs/archive.md](docs/archive.md).
- **Instance Purge**: `WorkflowInstancePurge.purge(ids)` deletes operator-selected terminal instances and all their satellites: signals, logs and offloaded payload files. No orphan stays. It refuses an active instance and a purge that leaves a dangling child or chain. `purge(ids, true)` also deletes all chain generations and all child instances of each Id. It never adds a parent. Each Id gets an outcome. `CleanupWorkflow` and `ArchiveWorkflow` use the same delete routine. See [docs/instance-purge.md](docs/instance-purge.md) and [ADR 0016](docs/adr/0016-instance-purge.md).
- **Effective-Once Side Effects (Idempotency Keys)**: The engine guarantees only at-least-once execution, so `execute()` (and `compensate()`) can re-run on retries, operator re-drives, and at-least-once event resumes. [StepContext](force-app/main/default/classes/StepContext.cls) exposes a read-only `idempotencyKey` that is stable across every re-execution of the same logical step yet distinct per `(instance, step)`. Forward it to an external system (e.g. as a Stripe `Idempotency-Key` header) for effective-once side effects without inventing your own dedup token. See [IdempotentChargeWorkflowExample](examples/main/default/classes/IdempotentChargeWorkflowExample.cls).
- **Capture-Once Local Values (`once()`)**: Stabilizes values generated _locally_ inside a step — generated reference numbers, Crypto-random tokens, random branch decisions, timestamps — so they do not drift across retries, yield/resume cycles, at-least-once event resumes, or operator re-drives. `ctx.captures().once(key, producer)` invokes the producer at most once per `(instance, step, key)` and returns the same durably recorded value on every subsequent re-execution. Captures are JSON-normalized for durability, so producers should return JSON-native values (capture a timestamp as epoch millis or an ISO string rather than a native `Datetime`), and a capture becomes durable once the step reaches its next checkpoint (complete/yield/sleep/suspend/graceful retry). Contrast with `idempotencyKey`: use `idempotencyKey` to make an **external API call** effective-once; use `once()` to keep a **locally generated value** stable. Capture-once lives on the `ctx.captures()` accessor. See [CaptureOnceWorkflowExample](examples/main/default/classes/CaptureOnceWorkflowExample.cls).
- **Step-History Guard**: The engine counts the step rows of an instance on each hop with one `COUNT()`. At `Step_History_Warn_Threshold__c` (default 5000) the dashboard shows a **LONG HISTORY** badge. At `Step_History_Ceiling__c` (default 10000) the engine fails the instance with `STEP_HISTORY_LIMIT`. The message tells you to use Continue-As-New. A successor starts a new count. See [docs/step-history-guard.md](docs/step-history-guard.md).
- **Strict Determinism Mode**: A dev and staging guardrail for `once()`. When `Revenant_Config__mdt.Strict_Determinism__c` is on, the engine records each wait decision of a step. When the step runs again with the same inputs and makes a different routing decision, the engine fails the instance with the category `STEP_NON_DETERMINISM`. It does this before it writes the decision, so the history and the compensation stack stay correct. The default is off. When off, it adds no SOQL and no DML. See [docs/strict-determinism.md](docs/strict-determinism.md) for the replay-safe operations.
- **Durable Rate Limiting (`RateLimiter`)**: A token bucket for each integration key. It keeps outbound calls to an external API (for example, Stripe or Slack) below a quota across all instances. The contract: an empty bucket makes a durable sleep, not a failure. When `RateLimiter.acquire(key).isAllowed` is false, return `StepResult.sleep(sleepDurationSeconds)`. When the API returns HTTP 429, return `StepResult.sleep` for the `Retry-After` time. Send `StepContext.idempotencyKey` with the callout. Then the API applies one effect when the step runs again. Take the token and call out in two steps, because Apex blocks a callout after DML. The callout step implements `CalloutStep`. The **Rate Limits** panel in System Doctor shows the live bucket for each key. See [ThrottledCalloutWorkflowExample](examples/main/default/classes/ThrottledCalloutWorkflowExample.cls) and [docs/rate-limiting.md](docs/rate-limiting.md).

### Integration & Monitoring

- **Platform Event Signaling**: External integrations, webhook listeners, or human-in-the-loop approvals wake up suspended workflows by publishing `Workflow_Event__e` platform events. The resuming step reads the inbound signal name and payload directly from `StepContext` via the signals accessor (e.g. `ctx.signals().getSignal('Approve:Order')`), and the engine marks observed signals consumed at the step's `COMPLETE` transition so at-least-once redelivered duplicates are never double-processed.
- **Effectively-Once Outbound Emit (`ctx.events().emit()`)**: A step can hand the engine one or more author-owned domain Platform Events to publish mid-workflow — `ctx.events().emit(new Order_Shipped__e(...))` — instead of calling `EventBus.publish()` itself. The engine buffers them and publishes them in the **same transaction that writes the step's append-only `COMPLETE`/`SPLIT` record**, before the next step begins, so retries, yields, suspends, operator re-drives, and at-least-once resumes that re-run `execute()` before that commit publish **nothing**, and a step already durably `COMPLETE` never re-executes and so never re-emits — producer-side effectively-once with no hand-rolled dedup token. Authors keep their own `__e` (use `publishBehavior=PublishAfterCommit`); the engine imposes no envelope. Delivery to subscribers stays at-least-once, so subscribers remain idempotent. This is the mid-flight outbound complement to inbound signals and the terminal lifecycle event. See [OrderChoreographyWorkflowExample](examples/main/default/classes/OrderChoreographyWorkflowExample.cls) (workflow A emits an event that starts workflow B).
- **Approver Notifications**: A step that waits for a human adds `.withNotification(WorkflowNotification.create(title, body).toInputKey('approverId'))` to its `waitForApproval(...)` or `suspend()` result. The engine sends one native Custom Notification (bell and mobile push) for each logical suspend, after the SUSPEND commits. A rollback or a re-suspend sends nothing. A notification error never stops the SUSPEND. Toggle: `Revenant_Config__mdt.Send_Notifications__c`. See [docs/approver-notifications.md](docs/approver-notifications.md).
- **Outbound Lifecycle Events**: The engine publishes a `Workflow_Lifecycle__e` platform event (outcome metadata only) each time an instance reaches a terminal state (`Completed`/`Failed`/`Compensated`/`Cancelled`), so a Flow **Pause** element or an external subscriber can react event-driven instead of polling — exactly one event per logical workflow (one per `ContinuedAsNew` chain). Fire-and-forget and operator-toggleable via `Revenant_Config__mdt.Publish_Lifecycle_Events__c`. See [docs/workflow-lifecycle-event.md](docs/workflow-lifecycle-event.md).
- **Salesforce Flow Interoperability**: Launches or signals workflows using Invocable Actions from Salesforce Flow, or executes standard Autolaunched Flows as steps within a workflow using the generic `WorkflowFlowStep` wrapper.
- **Batch Apex as a Step**: `WorkflowBatchStep` runs a `Database.Batchable` as one durable step. It launches the job one time, suspends, and resumes when the job ends. The step output gives the job status and counts, so `getNextStep()` can branch on it. The `Batchable` needs no Revenant code. The watchdog resumes the instance. It adds no new event and no new scheduled job. See [docs/batch-step.md](docs/batch-step.md).
- **Custom Metadata Alerts**: Supports operator-configurable failure notification thresholds (consecutive failures, sliding rate counts) using `Workflow_Alert_Config__mdt` custom metadata records.
- **Concurrency Limits (In-Flight Ceiling)**: Declare a maximum number of simultaneously in-flight instances per workflow definition via a `Concurrency_Config__mdt` record (same DeveloperName + `Default`-fallback convention as alerts). A bursty start is throttled to a safe ceiling — instances beyond the limit park in a throttled state and re-attempt admission automatically through the existing sleep/watchdog plumbing, with the slot released on every terminal transition and leaked slots reclaimed by the watchdog. Optional **admission priority** (0–9) admits critical work first. Set it per definition, or per start with `StartRequest.withPriority`. Instances with the same priority start in FIFO order. Aging makes sure that low-priority work does not wait forever. Distinct from `RateLimiter` (rate/throughput) and get-or-start dedup. See [docs/concurrency-limits.md](docs/concurrency-limits.md).
- **Circuit Breaker (Dependency Health)**: A step opts in with `CircuitBreakerGuarded` and names the shared dependency it calls; declare the breaker thresholds via a `Circuit_Breaker_Config__mdt` record (same DeveloperName + `Default`-fallback convention as concurrency). When failures across the fleet trip the breaker Open, guarded steps **fast-fail (park) before calling the down dependency** instead of stampeding it, then auto-recover through a half-open trial probe once it heals — with recovery landing within one watchdog cadence even for a quiet dependency. Distinct from `RateLimiter` (rate), `Concurrency_Config__mdt` (in-flight count), and `RetryPolicy` (per-step backoff). See [docs/circuit-breaker.md](docs/circuit-breaker.md).
- **Engine-Health Metrics Event**: When the toggle is on, each watchdog sweep publishes a `Workflow_Metrics__e` snapshot. For each definition, it holds the active counts for each status, the terminal counts in the last window and the oldest active age. An external pipeline sends it to Datadog, Grafana or Splunk. It adds 0 scheduled-job slots and not more than 3 SOQL for each sweep. A large snapshot uses chunks with one snapshot id. Default: off (`Revenant_Config__mdt.Publish_Metrics_Events__c`). See [docs/workflow-metrics-event.md](docs/workflow-metrics-event.md).
- **Platform Event Allocation**: System Doctor shows the used and the remaining Platform Event allocation of the org, as a number and as a percent. The panel shows a state: **Healthy**, **Warning** (80% or more) or **Critical** (95% or more). At Warning or Critical, the panel tells you what can stop, for example signal wake-ups and child-to-parent resumes. The read uses no SOQL query, DML statement, async job or Platform Event. See [docs/platform-event-headroom.md](docs/platform-event-headroom.md).
- **Async Apex Capacity Headroom**: System Doctor shows how much async Apex capacity the org has left: daily executions and pending executions. Each metric is Healthy, Degraded, Throttled, Critical or Unknown. **Throttled** means that the org is above its standard daily limit and runs on its elastic limit. A Critical metric shows **Chain handoff at risk** before the Queueable chain stops. Read-only. 1 SOQL for the read. No new object. See [docs/async-capacity.md](docs/async-capacity.md).
- **Global Admission Brake**: Four controls on `Revenant_Config__mdt` park new starts for all definitions: `Emergency_Stop__c`, `Auto_Brake_On_Capacity__c` (park while async capacity is Critical), `Auto_Brake_On_Throttle__c` (park while it is Throttled or Critical) and `Global_Max_Active_Instances__c`. In-flight instances continue and drain. After the brake opens, the next watchdog sweep sends parked starts to the gate. No new object, no new scheduled job. With all controls off, nothing changes. See [docs/global-admission-brake.md](docs/global-admission-brake.md).
- **Watchdog Liveness**: Each complete watchdog sweep writes its time. System Doctor shows Healthy, Stale or Unknown. A stall sends one alert. The check runs outside the watchdog. It can find a dead watchdog. See [docs/watchdog-liveness.md](docs/watchdog-liveness.md).
- **Native Report Types**: Two Custom Report Types, `Revenant Workflow Instances` and `Revenant Workflow Instances with Step Executions`, let an admin make reports, dashboards and scheduled digests. No code. Fields that can contain a pointer or an encoded value are not in the types. See [docs/report-types.md](docs/report-types.md).
- **Declarative Recurring Schedules (0-slot)**: Create a `Workflow_Schedule__c` record to run any workflow on a cron cadence — no Apex, and **zero additional scheduled-job slots** beyond the existing watchdog. See [docs/recurring-schedules.md](docs/recurring-schedules.md).
- **Debounced Starts (0-slot)**: `WorkflowDebouncer.startDebounced` or the **Debounce Seconds** field of the Start Workflow action runs a workflow one time after a burst of triggers stops. The run gets the last input. `maxWaitSeconds` caps the wait. A duplicate fire collapses through `startOrGet`. No new scheduled job. See [docs/debounce.md](docs/debounce.md).
- **Instance Stall Alert**: A non-terminal instance with no new step for `Stall_Threshold_Minutes__c` sends one alert. A new step resets the clock. No new job slot. See [docs/stall-alerts.md](docs/stall-alerts.md).
- **Workflow Topology Graph**: The instance detail and the Catalog show the step graph of a definition. For an instance, the graph shows the path of the run, the current step, its state, the awaited signal and the possible next steps. The edges come from the `WorkflowValidator` probe, so the graph is best-effort. It marks the routes that it cannot know and never shows them as "no path". Read-only. No new schema. See [docs/topology-graph.md](docs/topology-graph.md).
- **Schedule Health**: An enabled 0-slot schedule that does not fire within one sweep interval of its window shows as **Overdue**. A schedule whose last fire failed shows as **Last fire failed**. System Doctor and the Schedule Manager show both. Each problem sends one alert. No new job slot. See [docs/schedule-health.md](docs/schedule-health.md).

---

## System Architecture

```mermaid
graph TD
    Start([Start Workflow]) --> Enqueue[Enqueue WorkflowOrchestrator]
    Enqueue --> Run[WorkflowOrchestrator runs runStep]
    Run --> Hydrate[Hydrate Instance & Step State]
    Hydrate --> Exec{Execute Step}

    Exec -- COMPLETE --> Next{Has Next Step?}
    Next -- Yes --> SaveStack[Append Compensatable Steps]
    SaveStack --> Run
    Next -- No --> Finish[Status: Completed]

    Exec -- YIELD / SLEEP --> Suspend[Save State & Suspend]
    Suspend --> Resume[Signal Event / Timer Fired]
    Resume --> Enqueue

    Exec -- ERROR / CRASH --> Fail{Has Compensation Stack?}
    Fail -- Yes --> TransitionComp[Status: Compensating]
    TransitionComp --> Rollback[Run Compensation Steps LIFO]
    Rollback --> CompSuccess{All Rollbacks Done?}
    CompSuccess -- Yes --> TerminalComp[Status: Compensated]
    CompSuccess -- No --> RollbackFail{Compensation Step Fails?}
    RollbackFail -- Yes --> TerminalFail[Status: Failed]
    RollbackFail -- No --> Rollback

    Fail -- No --> TerminalFail[Status: Failed]
    TerminalFail --> Alert[WorkflowAlertManager Evaluates CMDT & Sends Email]
```

---

## Developer Guide

### 1. Define a Step

To create a step, implement the [WorkflowStep](force-app/main/default/classes/WorkflowStep.cls) interface (or [CompensatableStep](force-app/main/default/classes/CompensatableStep.cls) if rollback logic is required):

```java
public class ProvisionSandboxStep implements CompensatableStep {

    /**
     * Executes forward step logic.
     */
    public StepResult execute(StepContext ctx) {
        // Business logic execution
        String sandboxId = 'sb_98765';

        // Return COMPLETE action and output payload
        return StepResult.complete(null, new Map<String, Object>{'sandboxId' => sandboxId});
    }

    /**
     * Executes rollback logic if a subsequent step in the DAG fails.
     */
    public StepResult compensate(StepContext ctx) {
        // Hydrate forward step state from the context
        Map<String, Object> state = (Map<String, Object>)JSON.deserializeUntyped(ctx.stepStateJson);
        String sandboxId = (String)state.get('sandboxId');

        // De-provision resources
        System.debug('Deprovisioning sandbox: ' + sandboxId);
        return StepResult.complete(null, 'Deprovisioned');
    }
}
```

### 2. Define the Workflow DAG

Create a class implementing [WorkflowDefinition](force-app/main/default/classes/WorkflowDefinition.cls) to model step transitions. The contract has three methods: `getSteps()` declares the complete step inventory (required — it is what [`WorkflowValidator`](force-app/main/default/classes/WorkflowValidator.cls) checks the DAG against, see §9), `getInitialStep()` names the entry point, and `getNextStep()` routes transitions:

```java
public class OnboardingWorkflow implements WorkflowDefinition {

    /**
     * Declares the complete list of steps involved in the workflow.
     */
    public List<String> getSteps() {
        return new List<String>{
            'VerifyOrderStep',
            'ProvisionSandboxStep',
            'SendWelcomeEmailStep'
        };
    }

    /**
     * Designates the starting step.
     */
    public String getInitialStep() {
        return 'VerifyOrderStep';
    }

    /**
     * Determines the next transition step based on the outcome of the active step.
     */
    public String getNextStep(String currentStepName, StepResult result) {
        if (currentStepName == 'VerifyOrderStep') {
            return 'ProvisionSandboxStep';
        }
        if (currentStepName == 'ProvisionSandboxStep') {
            return 'SendWelcomeEmailStep';
        }
        return null; // Null indicates terminal completion
    }
}
```

### 3. Initiate Execution

Execute the workflow asynchronously from any Apex context (Triggers, Controllers, or Queueables):

```java
// Parameters: WorkflowDefinition ClassName, Unique Correlation Key, JSON Input
Id instanceId = WorkflowEngine.start(
    'OnboardingWorkflow',
    'Opp_Onboarding_006As00000abcde',
    '{"accountId": "001As0000012345", "vipOnboarding": true}'
);
```

**The request-object pattern.** Every engine entry point that takes more than a name/key/payload now accepts a small **request object** instead of a long telescoping argument list — `WorkflowEngine.StartRequest`, `WorkflowEngine.SignalRequest`, `WorkflowEngine.SignalOrStartRequest`, and `WorkflowDebouncer.DebounceRequest`. Each has a constructor for its required fields and fluent `with*` setters for the optional ones, and each entry point has a `List<...>` overload for bulk calls. The three-argument `start(...)` and `signal(...)` shortcuts above still exist for the common case; reach for the request object when you need attributes, a parent link, a dedup/idempotency key, or bulk processing:

```java
// Attach searchable business attributes and a parent link at start.
Id instanceId = WorkflowEngine.start(
    new WorkflowEngine.StartRequest('OnboardingWorkflow', 'Opp_Onboarding_006As00000abcde', inputMap)
        .withAttributes(new Map<String, String>{ 'region' => 'EU' })
        .withParent(parentInstanceId)
);

// Signal with an explicit idempotency key for at-least-once event sources.
WorkflowEngine.signal(
    new WorkflowEngine.SignalRequest(correlationKey, 'Approve:Order', '{"approved":true}')
        .withIdempotencyKey(inboundEventId)
);
```

### 4. Read Inbound Signals & Approvals

A step that suspends for an approval (`StepResult.waitForApproval(...)`) or an external event (`StepResult.suspend()`) is woken by `WorkflowEngine.signal(keyOrId, name, payload)` (or a `SIGNAL:`-typed `Workflow_Event__e`). On resume, the step reads the signal that woke it directly from `StepContext` — no SOQL against engine-internal objects, and no hand-rolled "consumed" marker.

**Accessor sub-objects.** `StepContext` groups its step-facing primitives onto six accessor sub-objects rather than exposing dozens of methods on the context itself: `ctx.signals()` (read inbound signals and child outcomes), `ctx.events()` (buffer outbound Platform Events), `ctx.captures()` (capture-once / patch markers), `ctx.logger()` (step breadcrumbs), `ctx.progress()` (progress reporting), and `ctx.retry()` (attempt/failure metadata). Plain state — `ctx.workflowInputJson`, `ctx.stepStateJson`, `ctx.previousStepOutput`, `ctx.idempotencyKey`, `ctx.previousRunAt`, `ctx.attempt`, `ctx.shouldYield()`, `ctx.isCancellationRequested()` — stays directly on the context. So signal reads go through `ctx.signals()`:

```java
public StepResult execute(StepContext ctx) {
    // Most recent signal of this name; never null.
    StepContext.Signal decision = ctx.signals().getSignal('Approve:Order');

    if (!decision.isPresent()) {
        // First run (or resumed by a timer): nothing has signaled us yet.
        return StepResult.waitForApproval('Order', 'Manager');
    }

    Map<String, Object> payload =
        (Map<String, Object>) JSON.deserializeUntyped(decision.payload);
    Boolean approved = (Boolean) payload.get('approved');

    return approved
        ? StepResult.complete('ApproveStep', payload)
        : StepResult.complete('RejectStep', payload);
}
```

Accessors available inside `execute()` and `compensate()`:

| Accessor                         | Returns                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ctx.signals().getSignals()`     | All pending signals, in arrival order (never null).                                                                                              |
| `ctx.signals().getSignals(name)` | Pending signals matching `name`, in arrival order.                                                                                               |
| `ctx.signals().getSignal(name)`  | The most recent pending signal of `name`, or a clean empty result (`isPresent() == false`, `payload == null`) when none is pending — never null. |
| `ctx.signals().hasSignal(name)`  | `true` if any pending signal matches `name`.                                                                                                     |

Consumption is engine-managed and tied to the step's successful `COMPLETE` (or `SPLIT`) transition: signals the step observes are marked consumed only once the step completes, so a step that yields or retries before completing re-observes the same pending signal, and an at-least-once redelivered duplicate cannot be reprocessed by a later step. Transitions that suspend and **re-run the same step** — `SUSPEND`, `WAIT_FOR_APPROVAL`, `SLEEP`, and `START_CHILD` — intentionally do _not_ consume, so the signal that resumes the step survives to be read. A `START_CHILD` step that also reads a kickoff signal should therefore check its child-completion signal before re-acting on the kickoff (or stash what it needs in step state). `Cancel` / `CancelWorkflow` control signals remain engine-handled and are never surfaced as readable payloads. See [`ApprovalSignalWorkflowExample`](examples/main/default/classes/ApprovalSignalWorkflowExample.cls) for a complete approve/reject example with a redelivery test.

#### Reading signals inside parallel branches

When a step reads a signal while running as one branch of a parallel (scatter-gather) fan-out, the engine **atomically claims** each signal it reads (moving it to an internal `Processing` state) so two concurrent branches can never both process the same payload; the claim is promoted to consumed when the branch completes, and rolled back if the branch yields/suspends/retries. Each branch consumes (and rolls back) only the signals it itself claimed, tracked per row, so it never disturbs a signal a sibling has claimed or merely observed. A parallel instance suspended on a signal is resumed branch-by-branch when the signal arrives, and a bulk signal to many parallel instances wakes their branches with a single platform-event publish.

Claims are bounded for governor safety. A branch that needs to inspect **many distinct signal names** should call `ctx.signals().getSignals()` once and filter in memory rather than issuing a separate `ctx.signals().getSignal(name)` / `ctx.signals().hasSignal(name)` lookup per name: each named claim is its own DML statement and lock query, so beyond an internal claim budget the overflow reads degrade to **at-least-once** (read without claiming) instead of failing. `getSignals()` claims a whole page in one statement and stays exactly-once. [`ParallelSignalFanInWorkflowExample`](examples/main/default/classes/ParallelSignalFanInWorkflowExample.cls) is the copyable reference for this fan-in pattern.

Because claiming writes uncommitted DML, a parallel-branch step that makes an **HTTP callout whose endpoint or body comes from the signal payload** must implement the [`CalloutStep`](force-app/main/default/classes/CalloutStep.cls) marker. Such a step reads signals _without_ claiming (at-least-once delivery instead of exactly-once), so the callout is legal; use distinct signal names per branch or idempotent callouts when relying on this mode. A `CalloutStep` may also be `TimeoutConfigurable`: the engine defers its pre-execution timeout write past `execute()` (and past `compensate()` for a `CalloutStep` that is also a `CompensatableStep`) so the synchronous callout is not blocked by uncommitted work (the step's timeout was already armed when it was queued, so the watchdog stays in effect).

**Recommended pattern — keep exactly-once _and_ the callout by splitting them into two steps.** The at-least-once `CalloutStep` mode above exists because a single step cannot atomically own two un-rollback-able concerns: a signal _claim_ is transactional DML, but an HTTP callout is not, and the two cannot be made to commit or roll back together. Rather than dropping the signal claim to at-least-once, give each concern its own step:

1. A **signal-wait step** reads the signal the normal (claiming) way — pure transactional DML, so consumption stays **exactly-once** — and on receipt transitions (`StepResult.complete('DoCallout', payload)`) to
2. A **callout step** that issues the HTTP callout from the payload it was handed. With no signal claim in its transaction, this is an ordinary callout the engine already makes safe (continuation + deferred timeout), so its only commit concern is the callout itself.

This decomposition removes the claim-vs-callout conflict entirely: the signal is consumed exactly once in step 1, and the callout in step 2 carries no uncommitted signal DML. Reach for the inline `CalloutStep`+signal mode only when the callout must react to the signal _in place_ — e.g. a compensating callout fired in response to a signal during unwind, where the wait and the callout cannot be pre-split — and make that callout idempotent.

#### Compensation Stack Contract for Parallel Workflows

When orchestrating parallel (scatter-gather) branches that implement `CompensatableStep`, the engine maintains a strict, durable compensation contract:

- **Push (Forward Phase)**: As each parallel branch step completes successfully, it appends its step name atomically to `Compensation_Stack__c` on the `Workflow_Instance__c` record. The push order corresponds exactly to the real-time completion order of the branches.
- **Pop (Rollback Phase)**: If one branch fails, the engine transitions the instance to `Compensating`. Sibling branches that are in-flight or pending are not compensated (only steps successfully completed and recorded in `Compensation_Stack__c` have their `compensate()` method invoked). Note that under standard compensation routing, pending sibling step execution records remain in their current state in the database and are not automatically updated to `Cancelled`. The engine then pops completed branch steps from `Compensation_Stack__c` one by one in LIFO (Last-In-First-Out) order, executing their `compensate()` methods in the exact reverse order of their forward completion.
- **Idempotency & Redelivered Signals**: Late-arriving completion signals for cancelled branches, or redelivered duplicate completion signals for completed branches during rollback, are safely ignored by the engine. They do not trigger a re-run of any `compensate()` method or forward execution.

See [ParallelSagaFanoutWorkflowExample](examples/main/default/classes/ParallelSagaFanoutWorkflowExample.cls) for a complete reference implementation and [ParallelSagaFanoutWorkflowExampleTest](examples/main/default/classes/ParallelSagaFanoutWorkflowExampleTest.cls) for the integration and redelivery tests.

### 5. Wait for a Human Approval

The suspend→signal→resume pattern combined with saga rollback on rejection is the most common enterprise durable-workflow shape — and the one that native Approval Processes cannot express, because they have no durable multi-step orchestration or compensating rollback. [`ApprovalWorkflowExample`](examples/main/default/classes/ApprovalWorkflowExample.cls) is the copyable reference. Three elements work together:

**1. A compensatable forward step** — any step that implements `CompensatableStep` and does real work before the approval gate. The engine pushes its name onto `Compensation_Stack__c` when it completes, so the work can be automatically rolled back if the workflow is later rejected.

**2. The approval gate** — a `WorkflowStep` that reads the inbound decision signal from `StepContext` and surfaces the payload as its output, leaving routing to the DAG:

```java
public StepResult execute(StepContext ctx) {
    StepContext.Signal decision = ctx.signals().getSignal('Approve:PurchaseApproval');

    if (!decision.isPresent()) {
        // First run: nothing decided yet -- suspend until an approver signals the workflow.
        // The second argument is an optional Custom Permission API name the dashboard
        // requires an approver to hold; null leaves the gate unrestricted (pass e.g.
        // 'Workflow_Admin' to restrict who may decide).
        // withNotification sends one bell and mobile notification to the approver
        // in the workflow input when the wait commits (see docs/approver-notifications.md).
        return StepResult.waitForApproval('PurchaseApproval', null)
            .withNotification(
                WorkflowNotification.create('Purchase approval needed', 'Approve or reject the purchase.')
                    .toInputKey('approverId')   // or .toRecipient(userId), .toRecordOwner(recordId)
            );
        // Need a deadline? Chain the fluent timeout instead of a longer arg list:
        //   return StepResult.waitForApproval('PurchaseApproval', null)
        //       .withApprovalTimeout(86400, 'PurchaseApprovalTimedOut');
    }

    // Resume: forward the decision payload; getNextStep() will route to approve or reject.
    Map<String, Object> payload = (Map<String, Object>) JSON.deserializeUntyped(decision.payload);
    return StepResult.complete(null, payload);
}
```

The gate notifies the approver one time for each wait. A re-suspend of the same wait sends nothing. You do not write `Messaging.*` code.

**3. DAG-level approve/reject routing** in `getNextStep()`:

```java
public String getNextStep(String currentStepName, StepResult result) {
    if (currentStepName == 'ApprovalWorkflowExample.RequestApprovalStep') {
        Map<String, Object> decision =
            (Map<String, Object>) JSON.deserializeUntyped(result.directive().outputJson);
        Boolean approved = (Boolean) decision.get('approved');
        return approved
            ? 'ApprovalWorkflowExample.PlaceOrderStep'
            : 'ApprovalWorkflowExample.RejectStep';
    }
    ...
}
```

**Delivering the decision.** An Admin or Flow Builder uses the **Signal Workflow** invocable action (`WorkflowSignalInvocableAction`) with:

- _Correlation Key / Instance ID_ — the workflow correlation key (or instance Id)
- _Signal Name_ — `Approve:PurchaseApproval` (i.e. `Approve:` + the approval key passed to `waitForApproval`)
- _Payload JSON_ — `{"approved":true}` or `{"approved":false,"reason":"..."}`

From Apex the equivalent call is:

```java
WorkflowEngine.signal(correlationKey, 'Approve:PurchaseApproval', '{"approved":true}');
```

**Saga rollback on rejection.** The reject step throws a `WorkflowEngine.WorkflowException`. Because the prior `CompensatableStep` is on `Compensation_Stack__c`, the engine automatically calls its `compensate()` method in LIFO order — reading the original step output from `ctx.stepStateJson` to retrieve any resource identifiers — and the instance reaches `Compensated` when the rollback is done. No additional wiring is required: the stack is maintained by the engine whenever a `CompensatableStep` completes on the forward path.

**Deliberate, terminal failures — `StepResult.fail(reason)`.** For a _planned_ business-rule failure ("order already refunded", "account closed", "KYC rejected"), return `StepResult.fail(reason)` instead of throwing. Unlike a thrown exception — which surfaces an Apex stack trace in `Error_Message__c` / on the dashboard — `fail()` records your operator-readable `reason` verbatim and stops the workflow in **zero retry hops** (it is Revenant's non-retryable / permanent-failure primitive, the terminal counterpart to opt-in `StepResult.retry(policy)`). An `AutoRetryConfigurable` policy does not apply to `fail()`. The engine uses the policy only when `execute()` throws. It honors the same compensation contract: with a non-empty `Compensation_Stack__c` the instance transitions to `Compensating` and runs `compensate()` LIFO; with no stack it goes straight to `Failed`. Pass structured data with `StepResult.fail(reason, failureData)` — it is persisted on the failing step's `Error_Details__c` for downstream compensation/alerting to inspect.

```java
public StepResult execute(StepContext ctx) {
    if (orderAlreadyRefunded(ctx)) {
        return StepResult.fail(
            'Order already refunded',
            new Map<String, Object>{ 'orderId' => ctx.signals().getSignal('Order').payload }
        );
    }
    ...
}
```

### 5b. Bridging a native Approval Process (Standard Case Example)

Revenant hooks directly into Salesforce's **native Approval Process** (and the standard **Approval Requests** tab, Approvals Home page, and standard related lists) without requiring custom LWC pages or new objects. Standard SObjects (like `Case` or `Opportunity`) that already undergo approval processes can drive and resume Revenant workflows.

[`NativeApprovalWorkflowExample`](examples/main/default/classes/NativeApprovalWorkflowExample.cls) is the reference for wiring the two together using the standard `Case` object and a clean Apex-trigger bridge:

1. **Start & Submission**: When a `Case` is created, the after-insert trigger [`CaseApprovalBridgeTrigger`](examples/main/default/triggers/CaseApprovalBridgeTrigger.trigger) starts the workflow (using the `Case.Id` as the correlation key). When the workflow reaches `RequestApprovalStep`, the step automatically queries the Case and submits it into the native Salesforce Approval Process (`Case.Revenant_Trigger_Approval_Example.approvalProcess-meta.xml`).
2. **Approval Request Inbox**: The record immediately appears in the standard Salesforce **Approval Requests** tab (listing the native `ProcessInstanceWorkitem`). The designated approver reviews and approves/rejects it there.
3. **Resume Hook**: On approval/rejection, the native process performs a field update to `Case.Approval_Status__c` (e.g., setting it to `'Approved'` or `'Rejected'`).
4. **Trigger Signal**: The after-update trigger (`CaseApprovalBridgeTrigger`) detects this status change, queries the approver's comments from `ProcessInstanceStep`, and calls `WorkflowEngine.signal()` to resume the suspended workflow.

This approach keeps your implementation completely standard, bulk-safe by construction, and fully testable in Apex unit tests ([`NativeApprovalTriggerBridgeExampleTest`](examples/main/default/classes/NativeApprovalTriggerBridgeExampleTest.cls)).

Revenant still contributes what a native Approval Process cannot express on its own: durable multi-step orchestration and saga rollback on rejection (`ReserveBudgetStep` unwinds via `Compensation_Stack__c` automatically if rejected).

This is example-only wiring on the standard `Case` object: the trigger fires on every Case in the org, not just demo records, which is fine for a reference example but would need scoping (e.g. a dedicated Record Type) before adapting this for a real deployment where `Case` already carries other business processes.

### 6. Parent→Child Workflow Composition

The engine ships full parent→child orchestration: `StepResult.startChild()` suspends the parent, runs the child in its own durable Queueable chain, and wakes the parent with a `ChildCompleted:<childKey>` Platform Event when the child **successfully completes**. The parent reads the result with `getChildOutcome`. [`ChildWorkflowCompositionExample`](examples/main/default/classes/ChildWorkflowCompositionExample.cls) is the copyable reference — a loan-application parent that delegates credit scoring to a child and then branches on the child's score.

**Contract that authors must get exactly right**

| Concern               | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Suspend**           | Return `StepResult.startChild(childWorkflowName, childKey, input)` from the step that launches the child. The engine suspends the parent automatically — do **not** also return `StepResult.suspend()`.                                                                                                                                                                                                                                                      |
| **Child output**      | The child's final outcome (status, error message, and output) can be read with `ctx.signals().getChildOutcome(childKey)`. This is the preferred way to distinguish a successful child from a failed, compensated, or cancelled one without hand-rolled SOQL. A `ChildCompleted:<childKey>` or `ChildFailed:<childKey>` signal only wakes the parent. It has no payload, and `getSignal` never gives a payload for these names. See [ADR 0022](docs/adr/0022-engine-provenance-child-outcomes.md). |
| **Idempotent resume** | The step that launched the child also handles the resume: check for the child outcome first, then act on it. Return `StepResult.complete()` (not `suspend()`) on the resume path — returning COMPLETE triggers engine-managed signal consumption, so an at-least-once redelivered duplicate completion or failure event cannot double-advance the parent.                                                                                                    |
| **Idempotent launch** | The engine automatically dedupes child launches against the deterministic `(Parent_Instance__c, Correlation_Key__c)` pair. If `startChild()` is called again during a re-entrant hop or watchdog re-check, and the active child already exists, the engine resolves to an idempotent re-suspend without starting a duplicate or failing the parent.                                                                                                          |
| **Cancellation**      | `WorkflowEngine.cancel(parentId)` cancels the parent and all of its active descendants (root-first traversal over `Parent_Instance__c`), so explicitly cancelling a parent reaps its in-flight children. (Use `WorkflowEngine.cancel(parentId, true)` to also run each cancelled instance's compensation stack.) A parent that **fails** also cancels its in-flight children (see below). |

**Parent failure cascades to children (issue #94).** When a parent becomes `Failed`, `Compensated` or `CompensationFailed`, the engine cancels its in-flight descendants.

- **Same path as cancel.** The cascade walks the same `Parent_Instance__c` child query as `cancel()`, root first, one level per event. It cancels each node through the same node cancel as `WorkflowCancellation.cancelWithCompensations()`. A child with a `Compensation_Stack__c` rolls back: status `Cancelling`, then `Cancelled` (or `CompensationFailed` if an undo step fails). A stalled child rollback (`CompensationFailed`) resumes under the cancel phase.
- **Asynchronous.** The parent transition publishes one `CASCADE_CANCEL` `Workflow_Event__e`. It runs no query. If the DML budget is spent, a Queueable with no delay runs the request instead (issue #310). A child that is linked after the pass is also covered: the after-insert trigger requests a cascade when the new child's parent has already failed (issue #241). The engine reaps the children in a new transaction. An error in the cascade does not fail the parent.
- **Left untouched:** terminal descendants (`Completed`, `Failed`, `Compensated`, `Cancelled`, `ContinuedAsNew`) and descendants already `Cancelling`.
- **Idempotent.** A redelivered event does nothing more. Every event re-checks the parent: a parent that is redriven before an event arrives keeps its remaining children.
- **Bulk-safe.** The cascade walks the tree one page at a time: each event reads at most 201 rows and cancels at most 200 nodes. A parent is cancelled before its children. The SOQL/DML cost of one pass does not grow with tree width.
- **Retry.** A failed pass rolls back. A delayed Queueable retries each request alone (backoff 1, 2, 4, 8 minutes; 5 attempts in total). A lock on a busy child clears; a bad node stops only its own request.
- **Opt out.** Set `Revenant_Config__mdt.Cascade_Cancel_Children_On_Failure__c` to `false`. Then the children of a failed parent continue to run, and a late child is not cancelled.

**Minimal launcher + resume step**

```java
public class RequestCreditCheckStep implements WorkflowStep {
    public StepResult execute(StepContext ctx) {
        String childKey = 'CreditCheck_' + ctx.workflowInstanceId;
        StepContext.ChildOutcome outcome = ctx.signals().getChildOutcome(childKey);

        if (outcome.isPresent()) {
            if (outcome.isSuccess()) {
                // Resume: read the child's output.
                Map<String, Object> childResult = (Map<String, Object>) JSON.deserializeUntyped(
                    WorkflowPayloadOffload.resolvePayload(outcome.output, ctx.workflowInstanceId)
                );
                // ... inspect childResult and return StepResult.complete(nextStep, output)
            } else {
                // Fallback: child failed, compensated, or was cancelled.
                // ... handle failure (e.g. route to a fallback step)
            }
        }

        // First run or re-entrant hop: start the child and suspend.
        // The engine handles re-entrancy idempotently (no duplicate is started).
        Map<String, Object> input = (Map<String, Object>) JSON.deserializeUntyped(ctx.workflowInputJson);
        return StepResult.startChild('MyChildWorkflow', childKey, input);
    }
}
```

The correlation key format `'<prefix>_' + ctx.workflowInstanceId` guarantees uniqueness across concurrent parent instances while remaining stable across retries of the same step.

### 7. Flow Interoperability (Start, Signal, Read, Cancel)

Flow Builders interact with the engine through supported Invocable Actions (category **Revenant Workflows**) — no internal field API names required:

| Action                  | Apex Class                      | Purpose                                                               |
| ----------------------- | ------------------------------- | --------------------------------------------------------------------- |
| **Start Workflow**      | `WorkflowStartInvocableAction`  | Launch a durable workflow, returning its Instance Id.                 |
| **Signal Workflow**     | `WorkflowSignalInvocableAction` | Send a signal (approve, cancel, resume) to a running instance.        |
| **Get Workflow Status** | `WorkflowStatusInvocableAction` | Read an instance's outcome back into Flow (read-only).                |
| **Cancel Workflow**     | `WorkflowCancelInvocableAction` | Cancel an instance and its active children, with or without rollback. |

**Reading a workflow's outcome.** _Get Workflow Status_ accepts **either** a `Workflow_Instance__c` Id **or** a Correlation Key and returns typed outputs a Decision element can branch on:

- `found` — `false` (instead of a fault) when nothing matches the key/Id.
- `status` — the raw `Status__c` value (e.g. `Running`, `Completed`, `Failed`).
- `isTerminal` — `true` once the workflow has finished (`Completed`/`Failed`/`Compensated`/`Cancelled`).
- `isSuccess` — `true` only for `Completed`.
- `outputJson` — the workflow output, **fully rehydrated** even when it was offloaded to ContentVersion (>100k); never the raw storage pointer.
- `errorMessage` — failure detail from `Error_Message__c`.

The action is **strictly read-only** (no transition, enqueue, signal, schedule, or DML) and bulk-safe across Flow batch sizes. Lookup behavior differs by identifier, which matters for workflows that use `ContinueAsNew`:

- **By Correlation Key** — automatically follows the **`ContinuedAsNew`** chain and reports the live/terminal successor rather than a stale predecessor. **Use the correlation key for outcome polling whenever a workflow may continue-as-new.**
- **By Instance Id** — reads _that exact instance_ and deliberately does **not** follow the chain (an Id is a precise handle). The Id returned by _Start Workflow_ points at the original generation, so polling that saved Id on a continue-as-new workflow would keep reading the predecessor and miss the successor's outcome.

> Note: a single read returns the full rehydrated `outputJson` even for offloaded (>100k) payloads. A Flow batch that polls _many_ instances whose outputs are _all_ large/offloaded materializes them all at once and can approach the Apex heap limit; use smaller batch sizes for that case.

**Cancelling a workflow.** _Cancel Workflow_ takes the same **Correlation Key or Workflow Instance ID** input as _Get Workflow Status_ and finds the instance the same way (a key follows the `ContinuedAsNew` chain; an Id does not).

- **Run Compensations** — `true` (or empty) rolls back the completed steps that can roll back, last step first. The status goes `Cancelling`, then `Cancelled`. Each rolled-back step row is `Compensated`. `false` stops at once: status `Cancelled`, no rollback. `false` on a `Cancelling` instance stops its rollback. See [ADR 0004](docs/adr/0004-cancel-workflow-invocable-action.md).
- **Idempotency Key** — optional. A repeat with the same key for the same instance does nothing. All keyed signals (Signal Workflow) use the same keys, so do not reuse the key of a different signal.
- Outputs: `found` (`false` instead of a fault), `workflowInstanceId`, `cancelled`, `isCompensating`, and `status`. `cancelled` is `false` when the instance is already finished, when a rollback is requested and a rollback already runs, when the key was already used, or when another row did the cancel.

The action cancels active children through the engine cascade. It never faults on a finished instance. SOQL and DML **statements** do not grow with the Flow batch size. A repeat cancel with rollback does not start a second rollback. When two rows in one batch find the same instance, the first row that can act wins. A parent row with Run Compensations `false` also stops a child that another row asked to roll back.

> Limits: each rollback row writes about 5 DML rows (claim, step cancel, compensation step, instance update, orchestrator event). Keep a batch under about 1,500 rollback rows (the limit is 10,000 DML rows). A key follows at most 50 `ContinuedAsNew` generations, the same as _Get Workflow Status_.
>
> Access: like _Signal Workflow_, the action runs in system mode and has no custom-permission check. Give access to the Apex class only to trusted users, and do not expose it in a guest screen flow.

**Reference recipe** — start a workflow, then later branch on its outcome:

1. A record-triggered Flow calls **Start Workflow** (`workflowName`, a stable `correlationKey`, optional `inputJson`).
2. Later (a scheduled Flow, a screen action, or a subsequent automation) calls **Get Workflow Status**, passing that same `correlationKey` (preferred — it resolves continue-as-new chains; the saved Id only reads the original generation).
3. A **Decision** element branches: `found = false` → not found; `isSuccess = true` → success path; `status = Failed` → surface `errorMessage`; `isTerminal = false` → keep waiting; default → ended without success (e.g. Cancelled/Compensated).

The autolaunched Flow `Revenant_Read_Workflow_Status_Example` (`examples/main/default/flows/`) implements step 2–3 verbatim.

**Executing Flows as Steps.** The engine provides a bundled step class `WorkflowFlowStep` to execute standard Autolaunched Flows as steps within a workflow:

- The step's input JSON is expected to be a JSON object with:
  - `flowName` (String, required): The developer name of the Autolaunched Flow to invoke.
  - `variables` (Map, optional): Key-value pairs representing the input variables passed to the Flow.
- The step returns a `StepResult.complete` with the Flow's output parameters as its JSON output.

**At-Most-Once Flow Execution Guarantee.** Because step bodies are executed under an _at-least-once_ contract, the engine guards `WorkflowFlowStep` using its capture-once (`once()`) idempotency machinery. The first time a Flow is executed for a given step visit, its output parameters are durably recorded in the step's audit log (`Captured_Values__c`). On any subsequent sequential re-execution (due to a watchdog sweep or stray orchestrator hop), the engine retrieves the original Flow outputs directly from the audit log without re-invoking the Flow, preventing duplicate Flow-driven DML, emails, or callouts.

_Honest Boundary:_ The guard is best-effort under concurrent re-hops (mirroring the engine's general terminal-window deduplication boundary). Flow Builders whose Flows interact with external systems should still design their Flow logic to tolerate at-least-once invocation where possible.

**Executing Batch Apex as Steps.** `WorkflowBatchStep` runs a `Database.Batchable` as one durable step. Extend it and override `bind()`, or give it the input `batchClass`, `scopeSize`, `input` and `failOnError`. The step launches the job one time and suspends. The watchdog resumes the instance when the job ends. The step then completes with `status`, `succeeded`, the batch counts and `firstError`. See [docs/batch-step.md](docs/batch-step.md) and [BatchStepWorkflowExample](examples/main/default/classes/BatchStepWorkflowExample.cls).

### 8. Read a Workflow's Result (Apex)

For Apex callers — ISVs, trigger handlers, batch jobs, invocable wrappers — `WorkflowStatusRead.getStatus` is the **supported read contract** (it returns the `WorkflowEngine.WorkflowStatus` DTO). Do not query `Workflow_Instance__c` fields directly: the field names are internal, and `Output__c` silently holds a storage pointer (not the real value) when the output exceeds 100k characters.

```java
// By instance Id (precise handle — does not follow ContinuedAsNew chains)
WorkflowEngine.WorkflowStatus ws = WorkflowStatusRead.getStatus(instanceId);

// By correlation key (preferred for polling — picks the live/latest run)
WorkflowEngine.WorkflowStatus ws = WorkflowStatusRead.getStatus(correlationKey);

// Bulk variants (constant SOQL, regardless of list size)
List<WorkflowEngine.WorkflowStatus> results = WorkflowStatusRead.getStatus(idList);
List<WorkflowEngine.WorkflowStatus> results = WorkflowStatusRead.getStatus(keyList);
```

**`WorkflowStatus` fields:**

| Field            | Type      | Description                                                                                                                                                                                                                                                     |
| ---------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instanceId`     | `Id`      | The `Workflow_Instance__c` record Id.                                                                                                                                                                                                                           |
| `definitionName` | `String`  | The workflow class name (`Workflow_Name__c`).                                                                                                                                                                                                                   |
| `correlationKey` | `String`  | The correlation key the instance was started with.                                                                                                                                                                                                              |
| `status`         | `String`  | Raw `Status__c` value (e.g. `Running`, `Completed`, `Failed`).                                                                                                                                                                                                  |
| `isTerminal`     | `Boolean` | `true` when the workflow has reached a final state (`Completed`, `Failed`, `Compensated`, or `Cancelled`).                                                                                                                                                      |
| `errorMessage`   | `String`  | Failure detail from `Error_Message__c`; `null` unless the instance failed.                                                                                                                                                                                      |
| `output`         | `String`  | The **fully rehydrated** output string for terminal instances — transparently resolved from ContentVersion when the output was offloaded (>100k chars). `null` for non-terminal instances; blank string (`""`) for a terminal instance that produced no output. |

**Key semantics:**

- `output` is `null` for in-flight instances. `isTerminal = true` with `output = ""` means the workflow completed successfully with no output — this is distinct from a still-running instance.
- The **Id** overloads cost **at most 2 SOQL queries** (one for the instance(s), at most one more for ContentVersion rehydration) and **zero DML**. The **correlation-key** overloads resolve each key's winning instance from metadata first and fetch outputs only for the winners, costing a **small constant number of SOQL queries regardless of list size** (and **zero DML**) — bounded per key, so a single hot key reused across many terminal runs can neither crowd out other requested keys nor exhaust the heap. All overloads are safe to call from any Apex context.
- By correlation key, the active/live run is preferred over a recently-terminal one when a key has been reused. Lookup is case-insensitive (matching the correlation-key fields) and follows `ContinuedAsNew` chains via the shared root key, so polling the original key — **or any intermediate successor key** — returns the live/final successor, not a stale predecessor. `null` is returned (not an exception) when nothing matches.
- **Known limitation — don't reuse a chain's correlation key for an unrelated run while that chain is live.** Chain following matches on the shared `Root_Correlation_Key__c`, which a continue-as-new chain shares with _any_ independent run that reuses the same key. If you start a separate workflow with a correlation key that is also the root of a still-live continue-as-new chain, polling an intermediate successor key of that chain may resolve to the unrelated reused run. Use distinct correlation keys per logical workflow (the normal case) to avoid this; precise disambiguation would require walking the `Previous_Instance__c` lineage, which is intentionally out of scope to keep `getStatus` bounded and constant-SOQL.

#### Read a Workflow's Step Timeline (Apex)

`getStatus` returns the **outcome**; `WorkflowHistoryRead.getHistory` is its **timeline** complement — the ordered, append-order list of step executions for an instance (which steps ran, in what order, with attempt counts, timing, and a forward-vs-compensation flag). Like `getStatus`, it is a service-class read contract (returning the resident `WorkflowEngine.StepHistory` / `WorkflowEngine.StepHistoryEntry` DTOs). As with `getStatus`, do **not** query `Workflow_Step_Execution__c` directly: the field names are internal. `getHistory` is **strictly read-only** (constant SOQL, zero DML) and safe to call from any Apex context.

The timeline is **payload-free / heap-safe**: it never loads the potentially large `Error_Details__c` long-text (nor `Input__c`/`Output__c`). Derive the error/retry story from the lightweight fields:

- **ended in error** → `status` is a failure state (`Failed`, `Compensating`, `Compensated`, `Cancelling`, `Cancelled`; `Retrying` means an attempt failed and another is queued);
- **was retried** → `attempt > 0`;
- **full error text / stack trace** → `WorkflowHistoryRead.getStepError(executionId)` (loads one row, heap-bounded — a retried-then-succeeded step can still return retained detail here even under a success `status`).

```java
// Single instance — null when no instance matches; empty entries when it has no steps yet
WorkflowEngine.StepHistory history = WorkflowHistoryRead.getHistory(instanceId);
for (WorkflowEngine.StepHistoryEntry e : history.entries) {
  System.debug(e.stepName + ' ' + e.status + ' attempt=' + e.attempt);
  String detail = WorkflowHistoryRead.getStepError(e.executionId); // null unless error text recorded
}

// Bulk — constant SOQL regardless of list size; unmatched Ids are absent from the map
Map<Id, WorkflowEngine.StepHistory> byId = WorkflowHistoryRead.getHistory(idList);
```

**`StepHistory` fields:**

| Field         | Type                     | Description                                                                                                                                                                      |
| ------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `entries`     | `List<StepHistoryEntry>` | Step executions in append (execution) order, capped at `WorkflowHistoryRead.MAX_HISTORY_ROWS`.                                                                                  |
| `isTruncated` | `Boolean`                | `true` when the instance had more executions than the cap and `entries` was truncated.                                                                                         |
| `totalCount`  | `Integer`                | The real total step count. Equals `entries.size()` when untruncated (no extra SOQL); when `isTruncated`, the true total via a single `COUNT()` query run **only** on that path. |

**`StepHistoryEntry` fields:**

| Field             | Type       | Description                                                                                                                                                                                     |
| ----------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `executionId`     | `Id`       | The `Workflow_Step_Execution__c` record Id (stable identifier).                                                                                                                                |
| `stepName`        | `String`   | Logical step name; compensation executions carry the `<step>_Compensate` name.                                                                                                                 |
| `status`          | `String`   | Raw `Status__c`. Terminal: `Completed`, `Failed`, `Compensated`, `Cancelled`, `OperatorSkipped`, `ContinuedAsNew`. In flight: `Pending`, `Running`, `Retrying`, `Compensating`, `Cancelling`. |
| `attempt`         | `Integer`  | Retry attempt count (`0` on the first attempt).                                                                                                                                                |
| `startedAt`       | `Datetime` | When the execution was first appended to the trail.                                                                                                                                            |
| `endedAt`         | `Datetime` | Last modification of the terminal step-execution row (the engine reuses one row across retries, so this is the last modification, not per-attempt); `null` while in flight.                     |
| `totalDurationMs` | `Long`     | Total wall-clock `startedAt`→`endedAt` in ms, across **all** attempts including retry backoff (one row is reused per retry — not a single attempt); use `attempt` to disambiguate. `null` in flight. |
| `isCompensation`  | `Boolean`  | `true` for a compensation (rollback) execution. Convention-derived from the step name's `_Compensate` suffix — a step an author manually names ending in `_Compensate` would be a false positive. |

> **Errors are not on the timeline.** There is deliberately no per-entry error field: a heap-safe boolean would require filtering the `Error_Details__c` long-text (impossible in SOQL) or maintaining a separate flag across the engine's write path. Read whether a step ended badly from `status`, whether it was retried from `attempt`, and the full text from `getStepError(executionId)`.

**`getStepError`:** `WorkflowHistoryRead.getStepError(Id executionId)` → the full `Error_Details__c` for one step-execution row, or `null` for an unknown Id or a row with no error recorded. One SOQL query, heap-bounded to a single row.

**Key semantics:**

- Single form returns `null` for an unknown Id (not an exception) and a `StepHistory` with an **empty** `entries` list for a known instance that has logged no steps. The bulk form omits unmatched Ids from the map and includes known-but-empty instances with empty entries.
- **Metadata-only / heap-safe:** per-step input/output/error payload bodies are deliberately never loaded (terminal output comes from `getStatus`; per-step error text from `getStepError`).
- Reading is **governor-bounded** and zero DML, with a documented per-instance row cap (`WorkflowHistoryRead.MAX_HISTORY_ROWS`); a longer history is reported as `isTruncated = true` (with the real size in `totalCount`) rather than silently cut. The single-Id read costs **one** SOQL query in the common case (rows present and within the cap), a second only when truncated (`COUNT()`) or when probing existence. `getStepError` is one more query for a single row. The bulk read is constant-SOQL regardless of batch size (a grouped `COUNT()`, the row scan, and an existence probe only when some requested Ids are step-less).
- **Bulk input cap: at most `WorkflowHistoryRead.MAX_INSTANCES_PER_CALL` (2000) distinct instance Ids per call.** The bulk read totals each instance with a grouped aggregate `COUNT()`, and Apex aggregate SOQL cannot page beyond 2000 rows; passing more throws a `WorkflowEngine.WorkflowException` up front (before any query) naming the cap. Callers with more Ids must chunk them into batches of 2000 or fewer (which also matches the standard Batch Apex `execute()` scope). The single-Id form has no cap.
- **For valid input, a bulk read never reports a step-bearing instance as empty, and never exceeds the SOQL row governor.** The small grouped `COUNT()` and existence probe run first; the large row scan runs last, sized from the row budget still available, so even a batch whose ideal scan would blow past the 50,000-row limit degrades to graceful truncation instead of throwing. The scan shares that budget, so a very large instance can starve a sibling of retrieved rows — but the authoritative `COUNT()` still gives every instance its real `totalCount`, so a starved (or budget-truncated) instance comes back with `isTruncated = true` and its true `totalCount` (with whatever rows were retrieved, possibly none), never as a false-empty history. To get the full `entries` of such a history, re-read that instance singly.

### 9. Validate a Workflow Definition (Apex)

A `WorkflowDefinition` is otherwise only exercised at runtime: the engine resolves each step class lazily via `Type.forName` as it reaches it, so a typo'd successor, an entry point missing from `getSteps()`, or a step name that doesn't resolve to a real `WorkflowStep` only surfaces **mid-execution — after earlier forward steps (and their side effects) have already committed**, triggering a real compensation rollback in production. `WorkflowValidator` moves that detection to authoring/deploy time.

Call `WorkflowValidator.validate(workflowClassName)` — typically from an Apex test that runs in CI before deploy. It is **strictly read-only**: it creates no `Workflow_Instance__c`, writes no `Workflow_Step_Execution__c`, touches no compensation state, publishes no platform events, and enqueues no jobs. A single call returns **every** structural defect found (not just the first), each naming the offending step:

```java
@isTest
static void onboardingWorkflowIsWellFormed() {
    WorkflowValidator.ValidationResult result =
        WorkflowValidator.validate('OnboardingWorkflow');

    System.assert(
        result.isValid(),
        'OnboardingWorkflow DAG is malformed: ' + result.getMessages()
    );
}
```

`validate` flags: a definition class that doesn't resolve or doesn't implement `WorkflowDefinition`; a `getInitialStep()` that is blank or not contained in `getSteps()`; any `getSteps()` entry that doesn't resolve to an instantiable `WorkflowStep`/`CompensatableStep`; and duplicate `getSteps()` entries. It additionally runs a **best-effort** transition probe that drives `getNextStep(...)` for each declared step and flags any returned successor not in `getSteps()` — best-effort because `getNextStep` is data-dependent and cannot be fully enumerated. Inspect `result.defects` (each has a `code`, `stepName`, and `message`) or `result.getMessages()` for the full list. This is why `getSteps()` is part of the `WorkflowDefinition` contract: it is the authoritative step inventory the validator checks the DAG against.

To see the routes that the validator probe finds, click **Graph** in the dashboard Catalog. See **[docs/topology-graph.md](docs/topology-graph.md)**.

#### Lint step code for replay safety (`sf` plugin)

`WorkflowValidator` checks the DAG. It does not read step code. A step that calls `Datetime.now()`, `Math.random()`, `UserInfo`, `System.enqueueJob()`, or `EventBus.publish()` gets a new result each time the engine runs it again. The determinism lint finds these calls in the source, before deploy:

```bash
sf revenant lint determinism        # exit 1 on a HIGH defect
```

A call in `produce()` of a `CaptureProducer` is safe when the step reads the value with `once()`. See **[docs/determinism-lint.md](docs/determinism-lint.md)**.

Where `WorkflowValidator` checks the _definition's shape_, the next section validates _each invocation's payload_.

---

### 10. Validate Start Input Against a Contract (opt-in)

`WorkflowEngine.start(name, key, json)` and the **Start Workflow** invocable accept an opaque payload: a missing or misspelled field (`accountId` vs `AccountId`) is invisible until the first step dereferences it deep inside an async Queueable, surfacing as a cryptic `NullPointerException` on a `Failed` instance that a Flow builder can't diagnose. A workflow can **opt in** to synchronous, field-level start-input validation by implementing **`ValidatedWorkflow`** alongside `WorkflowDefinition`:

```java
public class OnboardingWorkflow implements WorkflowDefinition, ValidatedWorkflow {
    public WorkflowInputContract getInputContract() {
        return new WorkflowInputContract()
            .require('accountId', WorkflowInputType.STRING_TYPE)
            .require('amount', WorkflowInputType.DECIMAL_TYPE)
            .optional('vipOnboarding', WorkflowInputType.BOOLEAN_TYPE)
            .optional('startDate', WorkflowInputType.DATE_TYPE);
    }
    // ... getSteps() / getInitialStep() / getNextStep() as usual
}
```

A `WorkflowInputContract` is an ordered list of field specs — `require(name, type)` (must be present and non-null) and `optional(name, type)` (type-checked only when present). The seven `WorkflowInputType` primitives, each type-checked **strictly** and **without ever mutating the payload**:

| `WorkflowInputType` | Accepts (JSON) |
| ------------------- | -------------- |
| `STRING_TYPE`            | A JSON string. |
| `INTEGER_TYPE`           | A whole-number JSON value **within the signed 32-bit range** [-2147483648, 2147483647]; a whole number outside that range is rejected (use `LONG_TYPE`). Not a fractional number or a numeric string. |
| `LONG_TYPE`              | Any whole-number JSON value, including values outside the 32-bit range (not a fractional number or a numeric string). |
| `DECIMAL_TYPE`           | Any JSON number. |
| `BOOLEAN_TYPE`           | A JSON boolean (`true`/`false`, not `"true"`). |
| `DATE_TYPE`              | An ISO-8601 date (`yyyy-MM-dd`) — as a JSON string, **or** a native Apex `Date` in a `Map` input. |
| `DATETIME_TYPE`          | An ISO-8601 datetime — as a JSON string, **or** a native Apex `Datetime` in a `Map` input. |

The issue's generic **Number** maps to **`DECIMAL_TYPE`** (any JSON numeric); reach for `INTEGER_TYPE`/`LONG_TYPE` when the field must be a whole number.

**Validation checks the exact graph the engine persists.** The engine stores `inputJson` verbatim when it is set, otherwise it stores `JSON.serialize(input)`; validation mirrors that byte-for-byte, so what you validate is exactly what the first step receives:

- **`inputJson`** is validated as the raw object graph (it is preserved as-is). **Use `inputJson` to supply an object payload.**
- **`input`** (any value) is validated as it will be JSON-serialized — through the same `JSON.serialize` → `JSON.deserializeUntyped` round-trip the engine uses to persist. A native Apex `Date`/`Datetime` in a `Map` is therefore checked by its ISO form (matching `DATE_TYPE`/`DATETIME_TYPE`), and numbers normalize to the same kinds, so a `Map`, a typed Apex object, and a JSON string never disagree. Note that a **JSON-object _string_ passed as `input`** (e.g. `start(wf, key, '{"accountId":"A"}')`) is serialized to a quoted scalar string — the step receives a `String`, not an object — so a contract expecting object fields correctly fails validation. Pass such a payload via `inputJson` instead.

(Accepting a native `Date`/`Datetime` in a `Map` is an additive, permissive broadening; it rejects nothing that was previously accepted.)

**Fully backward compatible and free for the simple case.** A definition that does _not_ implement `ValidatedWorkflow` is never inspected — detection is a single in-memory `instanceof` on the already-resolved definition. Validation adds **zero SOQL and zero DML** to the start path and nothing to the `WorkflowOrchestrator` Queueable hot path; it is a pure parse-and-check that runs **before any `Workflow_Instance__c` is inserted and before any job is enqueued**, so the append-only audit trail is untouched on rejection.

**Only new instances are validated — dedup hits are never blocked.** Every start in Revenant is a get-or-start (it dedups on the correlation key), and `signalOrStart` folds a signal into that decision. The input contract is enforced **only for a request that actually creates a new instance** (whose start input will be persisted), and it still runs **before that insert**. A request that resolves to an **existing** instance — a get-or-start or signal-or-start dedup hit — is **not** validated: its fallback start input is never persisted, so an invalid/minimal fallback must not (and does not) block signal delivery or the return of the existing instance. This holds at both the engine layer (scalar and bulk) and the Flow layer.

**Child starts and continue-as-new are validated too.** The engine also checks the contract when a step creates an instance: `StepResult.startChild`, `StepResult.startChildren` and `StepResult.continueAsNew`. The same rules apply. The check runs before the insert. It reads the exact JSON that the engine saves. It does not check a child that already exists. A bad input throws `WorkflowInputException` in the step transaction, and no child or successor row is created.

- **Bulk children:** one error lists each bad child by correlation key. No child is created.
- **Continue-as-new:** the check runs before any write. A null input counts as an empty payload, so a contract with required fields rejects it.
- **Type lookup:** the engine uses the parent namespace to find the child class.
- **After a rejection:** the step transaction rolls back, and the crash handler fails the instance.

**Apex (scalar & bulk).** On invalid input for a **new** start, `start(...)` / `startOrGet(...)` throw a typed **`WorkflowInputException`** whose message enumerates **every** bad field (not just the first), with the structured list also available via `ex.getFieldErrors()` (each a `WorkflowInputFieldError` carrying `fieldName`, a `reason` of `MISSING` / `WRONG_TYPE` / `MALFORMED_JSON`, and the expected/actual type). Malformed JSON is reported as an input error, never as an uncaught `JSONException`. No instance row is created. A get-or-start / `signalOrStart` call that dedups to an existing instance returns/delivers normally even with an invalid fallback payload.

```java
try {
    WorkflowEngine.start('OnboardingWorkflow', key, '{"amount":"lots"}');
} catch (WorkflowInputException ex) {
    // ex.getMessage() enumerates: accountId is required but missing;
    //   amount expected DECIMAL_TYPE but was String
    for (WorkflowInputFieldError fe : ex.getFieldErrors()) { /* fe.fieldName, fe.reason ... */ }
}
```

The bulk `startOrGet(List<StartRequest>)` validates only the **fresh-start subset** (the requests that will create new instances), after the dedup decision and before the insert; consistent with the pipeline's all-or-none semantics, an invalid fresh start throws a single `WorkflowInputException` enumerating every bad field across every offending new-start request (tagged `request[i]`) and writes no rows. Requests that deduped to existing instances are unaffected.

**Flow (Start Workflow / Signal or Start invocables).** Both invocables surface a **branchable** result (`Is Valid` / `Validation Error`) instead of a hard Flow fault, and both honor the new-instance-only rule. A row whose input is contract-valid is delivered with `Is Valid = true` (new or deduped). A row with invalid input is **not** blocked up front: it is delegated to the engine so its dedup decides — a row that resolves to an **existing** instance is delivered (`Is Valid = true`; its unused fallback was never persisted), while a row that would create a **new** instance is rejected with `Is Valid = false` and a `Validation Error` enumerating the bad fields (no fault, no insert). Contract-valid rows batch through one bulk engine call, so one invalid new-start row never aborts its valid siblings.

A **debounced** `ValidatedWorkflow` start is armed immediately (`Is Valid = true` at arm time) and its input contract is enforced at **sweep time** — when the deferred start materializes as a new instance — **not** synchronously in Flow, because the dedup outcome is unknown when the debounce is armed. A contract failure at sweep is recorded on the debounce state (its `Error_Message__c` enumerates the bad fields) rather than surfaced as a synchronous `Is Valid = false`; the sweeper marks that debounce state failed with a bounded retry that quarantines instead of looping forever, and a failing debounced row never aborts its sibling debounce rows in the same sweep (each fires under its own savepoint). See [`ValidatedOnboardingWorkflowExample`](examples/main/default/classes/ValidatedOnboardingWorkflowExample.cls) for a copyable reference.

**Two-layer semantics — atomic in bulk Apex, per-row at the invocable.** The two entry points reject invalid input on deliberately different contracts, and the difference is by design:

- **Bulk Apex (`WorkflowEngine` bulk start): ATOMIC validation.** If any request's input is invalid, the whole batch is rejected with a single `WorkflowInputException` enumerating **every** bad field across **all** offending requests, and **zero** rows are written — fix all and retry. This preserves the engine's all-or-none bulk invariant: a validation-only partial-success would make bulk semantics mode-dependent (validation errors partial-succeeding while DML errors roll everything back), which is incoherent for programmatic callers.
- **Flow invocable (`WorkflowStartInvocableAction`): PER-ROW routing.** Each row is validated independently; an invalid row returns `isValid=false` + `validationError` (no Flow fault) while valid sibling rows still start. Per-row independence lives here because this is where the acceptance criterion's motivation lives — Flow can't catch Apex exceptions.

If a per-row, non-aborting **bulk Apex** API is ever needed, the additive path is a `validationError` field on `WorkflowEngine.StartResult` (deferred; not in v1).

---

### 10. List & Page Through Workflow Instances (Apex)

`getStatus` answers "what is the outcome of the instance I already hold a key/Id for?" — it cannot **discover** instances you have no handle to. `WorkflowInstanceQuery.findInstances` is the supported **enumeration** contract: "give me every `Running` instance of `OnboardingWorkflow`", "every `Failed` instance in the last hour". Use it instead of querying `Workflow_Instance__c` directly — the field/relationship API names are internal and namespace-sensitive, so hard-coding them breaks across managed-package namespaces and schema revisions.

It is **strictly read-only** (exactly **one** SOQL query per call, zero DML — regardless of page size or how many instances match) and **payload-free**: summaries deliberately omit the heavy long-text payloads (`Input__c` / `Output__c` / `Progress__c`), so a list call never materializes an offloaded-output storage pointer or exhausts the heap in bulk. Fetch a winner's full output per-Id via `getStatus`.

```java
// Page through every non-terminal instance of one definition (operator script / LWC controller path)
WorkflowEngine.InstanceCriteria criteria = new WorkflowEngine.InstanceCriteria();
criteria.definitionName = 'OnboardingWorkflow';
criteria.statuses = new Set<String>{ 'Pending', 'Running', 'Suspended' };
criteria.pageSize = 100; // null -> default (50); above the cap -> clamped to MAX_PAGE_SIZE (200)

List<Id> allIds = new List<Id>();
String cursor = null;
do {
  criteria.cursor = cursor; // pass the previous page's nextCursor back VERBATIM
  WorkflowEngine.InstancePage page = WorkflowInstanceQuery.findInstances(criteria);
  for (WorkflowEngine.WorkflowInstanceSummary s : page.entries) {
    allIds.add(s.instanceId); // then WorkflowStatusRead.getStatus(s.instanceId) for full output
  }
  cursor = page.nextCursor; // null on the last page
} while (cursor != null);
```

**`InstanceCriteria` (all fields optional; a null criteria or all-unset fields matches every instance):**

| Field            | Type          | Null / empty semantics                                                                                             |
| ---------------- | ------------- | ----------------------------------------------------------------------------------------------------------------- |
| `definitionName` | `String`      | Exact `Workflow_Name__c` match; null/blank matches **any** definition.                                             |
| `statuses`       | `Set<String>` | `Status__c IN` the set; null/empty matches **any** status.                                                         |
| `createdAfter`   | `Datetime`    | **Inclusive** `CreatedDate >=`; null is unbounded below.                                                           |
| `createdBefore`  | `Datetime`    | **Exclusive** `CreatedDate <`; null is unbounded above.                                                            |
| `modifiedAfter`  | `Datetime`    | **Inclusive** `LastModifiedDate >=`; null is unbounded below.                                                      |
| `modifiedBefore` | `Datetime`    | **Exclusive** `LastModifiedDate <`; null is unbounded above.                                                       |
| `pageSize`       | `Integer`     | Null → `WorkflowInstanceQuery.DEFAULT_PAGE_SIZE` (50); above `MAX_PAGE_SIZE` (200) → clamped; `<= 0` → throws.     |
| `cursor`         | `String`      | Opaque next-page token; null/blank starts at page one. Pass a page's `nextCursor` back **verbatim**; garbage throws. |

**`WorkflowInstanceSummary` (lightweight, payload-free):**

| Field            | Type       | Description                                                                                                          |
| ---------------- | ---------- | ------------------------------------------------------------------------------------------------------------------ |
| `instanceId`     | `Id`       | The `Workflow_Instance__c` record Id.                                                                               |
| `definitionName` | `String`   | The workflow class name (`Workflow_Name__c`).                                                                       |
| `correlationKey` | `String`   | The correlation key the instance was started with.                                                                 |
| `status`         | `String`   | Raw `Status__c` value (e.g. `Running`, `Failed`).                                                                   |
| `isTerminal`     | `Boolean`  | `true` for a terminal outcome (`Completed`, `Failed`, `Compensated`, `Cancelled`) — the **same** terminal set as `getStatus`. `ContinuedAsNew` is a non-terminal hand-off, so it reports `false`. |
| `createdAt`      | `Datetime` | `CreatedDate`.                                                                                                      |
| `lastModifiedAt` | `Datetime` | `LastModifiedDate`.                                                                                                 |

**`InstancePage`:**

| Field        | Type                            | Description                                                                                                       |
| ------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `entries`    | `List<WorkflowInstanceSummary>` | The page's summaries, newest first (`CreatedDate DESC, Id DESC`), at most `pageSize`. Empty when nothing matched. |
| `nextCursor` | `String`                        | Opaque cursor for the next page, or `null` on the last page. Pass back verbatim as `InstanceCriteria.cursor`.     |
| `hasMore`    | `Boolean`                       | `true` when a further page exists (i.e. `nextCursor != null`). Page until this is `false`.                        |
| `pageSize`   | `Integer`                       | The effective page size applied (after defaulting/clamping) — lets you observe when an over-cap request was clamped. |

**Key semantics:**

- **Time windows are half-open `[after, before)`.** The `after` bounds are **inclusive** (`CreatedDate`/`LastModifiedDate >=`) and the `before` bounds are **exclusive** (`<`). An instance whose timestamp lands exactly on `createdAfter`/`modifiedAfter` is **included**; one landing exactly on `createdBefore`/`modifiedBefore` is **excluded**. This lets adjacent windows (e.g. hour-by-hour sweeps) chain with no overlap and no gap.
- **Deep pagination is keyset-based, not `OFFSET`.** SOQL `OFFSET` is capped at 2,000 rows by the platform and throws beyond it, so a definition with millions of historical instances could not be paged past that with `OFFSET`. `findInstances` orders by the stable total ordering `CreatedDate DESC, Id DESC` and pages via a keyset predicate on `(CreatedDate, Id)`, so you can walk the **entire** result set — however deep — one bounded page at a time, with **no duplicates and no gaps**. The cursor is **opaque**: pass it back verbatim; do not parse, build, or mutate it. A garbage/tampered cursor throws `WorkflowEngine.WorkflowException`.
- **No exact total is exposed.** An unbounded, deeply-paged result set cannot be counted within a constant SOQL/heap budget, so there is deliberately no `totalCount`; page until `hasMore` is `false`. (A single `COUNT()` over a huge filtered set still counts rows against the 50,000 query-rows governor, so exposing it would break the constant-budget guarantee.)
- **ContinueAsNew is consistent with `getStatus`.** `findInstances` is a raw row enumeration, **not** a chain resolution: it returns each matching row on its own and does **not** collapse a continue-as-new chain to a single winner the way `getStatus(correlationKey)` does. A `ContinuedAsNew` predecessor generation is its own row, returned only when the `statuses` filter admits it (unset/empty, or explicitly includes `ContinuedAsNew`); and — matching `getStatus` — `ContinuedAsNew` is a non-terminal hand-off, so its summary's `isTerminal` is `false`. To resolve a chain to its live/final successor, take a matching row's `correlationKey` and call `getStatus(correlationKey)`.
- **Honest SOQL profile:** exactly **one** SOQL query per call and zero DML, no matter how many filters are set, the page size, or the total number of matching instances. Safe to call from any Apex context.

### 11. Navigate a Continue-As-New Chain (Apex)

`getStatus` gives the last outcome of a chain. `WorkflowChainRead.getChain` gives each generation, newest first. An Id gives the chain of that instance. A key gives the chain of the newest instance with that key.

```apex
WorkflowEngine.ChainPage page = WorkflowChainRead.getChain('nightly-sync');
for (WorkflowEngine.ChainGeneration g : page.entries) {
  System.debug(g.generation + ' ' + g.status + ' ' + g.outcome + ' ' + g.endedAt);
}
// page.totalCount = all generations; page.nextCursor = next (older) page, or null.
```

- Read-only. Max 5 SOQL for all chain lengths. One SOQL for a single generation. No DML.
- Page size 50 by default, max 200. Send `nextCursor` back in `WorkflowEngine.ChainRequest.cursor` with no change. Later pages stay on the chain of the first page.
- Unknown or blank input gives `null`.
- A later independent run with the same key is a separate chain.

See [docs/continue-as-new-chain.md](docs/continue-as-new-chain.md) for the fields, membership rules and limits.

---

## Operations & Alerting Configuration

Revenant supports Custom Metadata-driven failure alerting. Operators can configure notifications directly in Salesforce Setup without code modifications by creating **Workflow Alert Config** (`Workflow_Alert_Config__mdt`) records:

### Access Model (Three-Tier Least-Privilege)

Revenant ships least-privilege permission sets so that monitoring staff are granted exactly the access they need. The engine's replay correctness and saga integrity depend on the append-only `Workflow_Step_Execution__c` audit trail and the `Workflow_Instance__c.Compensation_Stack__c` LIFO field never being mutated out-of-band, so **do not** reach for `Revenant_Admin` just to let someone watch the dashboard. Pick the lowest tier that fits the persona:

| Tier | Persona | Assign | Can do | Cannot do |
| --- | --- | --- | --- | --- |
| **1. Read-only Operator** | NOC / support tier-2 / on-call monitoring | `Revenant_Operator` permission set | Open the `workflowDashboard` LWC; read every `Workflow_Instance__c`, `Workflow_Step_Execution__c` and `Workflow_Signal__c` (including rehydrated offloaded payloads; with a payload codec set, encoded payloads show as a redacted placeholder) | No create/edit/delete or `modifyAll` on any engine object; no recovery actions (re-drive, cancel, resume, compensate, pause/resume, redeliver, start, inject) |
| **2. Action-capable Operator** | Ops engineer trusted to recover stuck runs | `Revenant_Operator` **plus** the `Workflow_Operator_Action` custom permission **and** Apex access to `WorkflowDashboardCommandController` (e.g. via a small supplemental permission set) | Everything in Tier 1, plus the guarded recovery actions that mutate engine state | Still no direct record edit/delete of the append-only trail or the compensation stack (mutations run through system-mode engine Apex, never raw DML) |
| **3. Admin** | Revenant administrator / installer | `Revenant_Admin` permission set (unchanged) | Full Create/Edit/Delete + `modifyAll`/`viewAll` on all engine objects; every dashboard action; signal injection; step-skip | — |

How the gates map to permissions:

- **Dashboard visibility** is gated by `WorkflowDashboardSupport.checkAuthorization()`, which passes for holders of the `Workflow_Dashboard_View` custom permission (granted by `Revenant_Operator`), the `Workflow_Admin` custom permission (granted by `Revenant_Admin`), or the "Modify All Data" system permission.
- **State-mutating recovery actions** are separately gated by `WorkflowDashboardSupport.checkOperatorAction()`, which passes only for holders of the `Workflow_Operator_Action` custom permission, `Workflow_Admin`, or "Modify All Data". Because the read-only tier holds `Workflow_Dashboard_View` (not `Workflow_Admin`), **granting dashboard visibility never implicitly grants the ability to re-drive, cancel, or delete.**
- **Rate Limits panel** Apex access: the panel calls `WorkflowRateLimitController`. `Revenant_Operator` and `Revenant_Admin` grant it. If you grant dashboard access with a custom permission set or a profile, also grant this class.
- **Readiness panel** Apex access: the panel calls `WorkflowReadinessController`. `Revenant_Operator` and `Revenant_Admin` grant it. If you grant dashboard access with a custom permission set or a profile, also grant this class.
- **Fleet Health view** Apex access: the view calls `WorkflowFleetHealthController`. `Revenant_Operator` and `Revenant_Admin` grant it. If you grant dashboard access with a custom permission set or a profile, also grant this class.
- **Workflow graph** Apex access: the graph calls `WorkflowTopologyController`. `Revenant_Operator` and `Revenant_Admin` grant it. If you grant dashboard access with a custom permission set or a profile, also grant this class.
- **Signal injection** (`Workflow_Signal_Injection`) and **step-skip** (`Workflow_Step_Skip`) remain independently gated on their own custom permissions, layered on top of the action gate.

### Mapping Workflow Definitions to Alert Configurations

The engine maps a workflow's class name to a custom metadata record's `DeveloperName` (Workflow Alert Config Name) by replacing all non-alphanumeric characters (such as dots) with underscores:

- **Standard Class**: `OnboardingWorkflow` maps to `OnboardingWorkflow`
- **Inner Class / Nested Class**: `CalloutTimeoutWorkflowExample.CalloutWorkflow` maps to `CalloutTimeoutWorkflowExample_CalloutWorkflow`
- **Global Fallback**: If no specific configuration record matches a failing workflow, the engine automatically falls back to a record named **`Default`**.

### Configuration Fields

1.  **Enable Alerts** (`Enable_Alerts__c`): Checkbox to toggle alerts (both email and platform events) for this configuration.
2.  **Email Recipients** (`Email_Recipients__c`): A comma- or semicolon-separated list of target email addresses (e.g., `ops@example.com, alerts@example.com`). Revenant skips an address with an invalid shape and sends to the valid ones. If no address is valid, the config sends no email. The alert event still publishes when Publish Alert Event is on. Quoted local parts and non-ASCII domains are not valid.
3.  **Publish Alert Event** (`Publish_Alert_Event__c`): Checkbox toggle to publish a `Workflow_Alert__e` platform event when an alert is triggered. This can be used in addition to or instead of email alerting (if `Email_Recipients__c` is left blank).
4.  **Threshold Customization** (Optional - if left blank, alerts fire immediately on any failure):
    - `Consecutive_Failures_Limit__c`: Trigger alerts only after `N` consecutive executions fail.
    - `Failure_Count_Limit__c` and `Time_Window_Minutes__c`: Trigger alerts if `N` failures occur within a sliding window of `M` minutes.
    - `Stall_Threshold_Minutes__c`: Send one stall alert when an active instance makes no progress for `K` minutes. Blank disables it. See [docs/stall-alerts.md](docs/stall-alerts.md).

### Platform Event Routing (Workflow_Alert__e)

For modern ops routing (e.g., paging Slack, PagerDuty, Microsoft Teams, or mobile push), enable the **Publish Alert Event** toggle. The engine will publish a `Workflow_Alert__e` platform event with the following payload:

-   **Workflow Name** (`Workflow_Name__c`): The DeveloperName of the workflow.
-   **Workflow Instance Id** (`Workflow_Instance_Id__c`): The ID of the `Workflow_Instance__c` record.
-   **Correlation Key** (`Correlation_Key__c`): The external correlation key.
-   **Error Message** (`Error_Message__c`): The failure error message, stall details, or stack trace (truncated to 20k characters for safe heap handling).
-   **Alert Reason** (`Alert_Reason__c`): The trigger reason: `'Consecutive Failures'`, `'Sliding Window'`, `'Immediate'`, `'Stall'`, `'Watchdog Stall'`, `'Schedule Overdue'`, or `'Schedule Fire Failed'`.
-   **Threshold Values**: Carries the triggering policy limits: `Consecutive_Failures_Limit__c`, `Failure_Count_Limit__c`, `Time_Window_Minutes__c`, and `Stall_Threshold_Minutes__c`.

#### Instance Stall Alert

When a non-terminal instance makes no progress for `Stall_Threshold_Minutes__c`, the engine sends one `'Stall'` alert. Progress is the newest step row. The detector includes signal, child and approval waits. It skips an instance with a future sleep. The alert shows the current step and the idle time. A new step resets the clock. The check runs in the watchdog heartbeat. See [docs/stall-alerts.md](docs/stall-alerts.md).

#### Watchdog Stall Alert

When the watchdog heartbeat stops, the engine sends one `'Watchdog Stall'` alert. It uses the `WatchdogWorkflow` config, then `Default`. If no config exists, it sends no alert. The watchdog is stale when the time since its last complete sweep is more than 2 × the larger of the recorded and configured cadence (`Watchdog_Delay_Minutes__c`). The check runs outside the watchdog. It can find a dead watchdog. See [docs/watchdog-liveness.md](docs/watchdog-liveness.md).

#### Schedule Health Alert

When an enabled 0-slot schedule misses its window by more than one sweep interval, the engine sends one `'Schedule Overdue'` alert. When the last fire of an enabled schedule failed, it sends one `'Schedule Fire Failed'` alert for the failure streak. It uses the config for the schedule's workflow, then `Default`. If no config exists, it sends no alert. The engine never reports a disabled schedule. See [docs/schedule-health.md](docs/schedule-health.md).

#### Subscribing via Flow (No-Code Integration)

Admins can subscribe to `Workflow_Alert__e` via a standard record-triggered Flow in Setup. Under 10 minutes with zero Apex, you can:
1.  Create a **Platform Event-Triggered Flow** selecting `Workflow_Alert__e`.
2.  Add a **Decision** block to route based on `Alert_Reason__c` (e.g. route `'Sliding Window'` errors directly to PagerDuty, and `'Stall'` warnings to a Slack channel).
3.  Use the **HTTP Callout** (Flow Action) to post the payload details directly to your external webhook destination.

---

## Directory Structure

- `force-app/main/default/` - Core Engine & UI Components
  - `classes/` - Framework classes, queueables, finalizers, and scheduling utilities.
  - `objects/` - Core database schemas (`Workflow_Instance__c`, `Workflow_Step_Execution__c`), Platform Events, and Custom Metadata Types.
  - `lwc/` - Responsive visual monitoring timeline dashboard.
  - `reportTypes/` - Custom Report Types for Reports and Dashboards ([docs/report-types.md](docs/report-types.md)).
- `tools/revenant-lint/` - Rust core of the [determinism lint](docs/determinism-lint.md): lexer, rules, native CLI, and wasm build.
- `tools/sf-plugin-revenant/` - `sf revenant lint determinism` plugin. It loads the wasm core.
- `examples/quickstart/` - `HelloWorkflow`, the two-step [Quickstart](docs/quickstart.md) example, and its read-only check.
- `examples/main/default/` - Reference Architectures
  - `classes/` - Onboarding, Saga rollback, version upgrades, Apex Cursor parallel processing, HTTP Callout/Timeout Watchdog, and parent→child workflow composition implementations.
  - `triggers/` - Opportunity stage triggers demonstrating automated workflow instantiation.
  - `flows/` - Reference Flow demonstrating reading a workflow's outcome via the Get Workflow Status invocable action.

---

## Development & Testing

```bash
sf project deploy start          # deploy to default scratch org
sf apex run test -w 10           # run the full test suite
npm run test:global-api          # check the frozen global API (docs/global-api.md)
npm run test:quickstart          # check the quickstart runner, doc and scripts
npm run test:report-types        # check the Custom Report Types (docs/report-types.md)
npm run quickstart               # deploy, run and verify HelloWorkflow (docs/quickstart.md)
npm run test:determinism-lint    # Rust core and sf plugin tests (docs/determinism-lint.md)
```

For testing patterns — `WorkflowTestHarness`, step-level unit tests, governor limit guidance, and when to use each — see **[docs/testing.md](docs/testing.md)**.

For AI and Agentforce integration — `aiplatform.ModelsAPI`, multi-turn agent conversations, sessionId threading, a ReAct tool-calling loop, testing mocks, and org setup — see **[docs/agentforce.md](docs/agentforce.md)**.

---

## Watchdog Poller Scheduling (Hybrid Model)

Revenant implements a **Hybrid Watchdog Model** for high-precision, fail-safe step timeouts, sleeps, and retries:

1. **Dynamic High-Precision Scheduling**: When a step sleeps, retries, or registers a timeout, the engine dynamically schedules a seconds-level Apex job (`WorkflowSleepJob`, `WorkflowRetryJob`, or `WorkflowTimeoutJob`) to run immediately.
2. **Delayed Queueable Optimization**: For delays that fall between 1 and 10 minutes (multiples of 60 seconds), the engine automatically routes scheduling through **Delayed Queueables** (`System.enqueueJob(job, delayMinutes)`) instead of standard scheduled Apex. This consumes **0 scheduled job slots** while still executing precisely.
3. **Graceful Degradation (Overflow Protection)**: If the system has reached Salesforce's limit of 100 concurrent scheduled jobs, any failed `System.schedule` call falls back gracefully to tracking the timeout/sleep deadlines in the database (`Sleep_Until__c` and `Timeout_At__c`).
4. **Durable Safety Poller (Watchdog Workflow)**: A native, durable workflow (`WatchdogWorkflow`) runs perpetually (using continue-as-new) to sweep the database and resume/fail any instances that were not dynamically scheduled. Because it uses the Delayed Queueable optimization, the watchdog itself consumes **0 scheduled job slots** in production.

---

## Operator Configuration (Revenant Config)

Revenant settings can be configured without code modifications by editing the **Default** record of the **Revenant Config** (`Revenant_Config__mdt`) Custom Metadata Type:

1. **Use Dynamic Scheduling** (`Use_Dynamic_Scheduling__c` - Checkbox, default `true`):
   - **`true`**: The engine attempts precise, second-level scheduling via `System.schedule` first, falling back to the database watchdog only if limits are reached.
   - **`false`**: The engine completely bypasses `System.schedule` and writes all sleep/retry/timeout states directly to the database. All operations are then processed sequentially by the watchdog poller.
2. **Watchdog Delay Minutes** (`Watchdog_Delay_Minutes__c` - Number, default `10`):
   - The delay interval (between 1 and 10 minutes) before the watchdog enqueues its next self-chaining execution.
3. **Dedup Window Minutes** (`Dedup_Window_Minutes__c` - Number, default `1440`):
   - Controls **idempotent get-or-start** dedup for at-least-once event sources. `WorkflowEngine.start(...)` returns the existing instance's Id when a start arrives with a correlation key that matches an instance that is still active, **or** that became terminal (`Completed`/`Failed`/`Compensated`/`Cancelled`/`ContinuedAsNew`) within this many minutes — rather than throwing or spawning a duplicate that re-runs side effects.
   - **`0`** (minimum) preserves active-only behavior: only in-flight instances are deduped, and a redelivery after completion starts a fresh instance.
   - Active instances are always deduped regardless of this value. A blank correlation key is never deduped (a key is required to start).
   - Use `WorkflowEngine.startOrGet(...)` (or the **Start Workflow** Invocable's `Is New` output) to observe whether a call started a new instance or returned an existing one, without a re-query.
   - **Concurrency note:** the unique `Active_Correlation_Key__c` index is the hard backstop for two simultaneous _active_ starts (the loser receives the winner's Id). Terminal-window dedup is **best-effort under concurrent redelivery**: if a sibling run both starts and reaches a terminal state in the narrow window between a redelivery's lookup and its insert, a duplicate of the just-finished (in-window) run can still be created, because the unique index no longer applies once the original is terminal. Active redelivery and sequential post-completion redelivery are fully covered; closing the concurrent terminal race would require an extra per-start query and is intentionally not done to keep the start path to a single indexed SOQL.
4. **Storage Warning Threshold Percent** (`Storage_Warning_Threshold_Percent__c` - Number, default `75`):
   - The percentage of the org's data-storage allowance at or above which the System Doctor **Storage Footprint** panel flips to a warning state (see below). Operator-set, no code. Leave blank to use the documented default of 75%.
5. **Cascade Cancel Children On Failure** (`Cascade_Cancel_Children_On_Failure__c` - Checkbox, default `true`):
   - **`true`**: A parent that becomes `Failed`, `Compensated` or `CompensationFailed` cancels its in-flight descendants. Children with a compensation stack roll back. See [§6](#6-parentchild-workflow-composition).
   - **`false`**: The old behavior. The children of a failed parent continue to run until you cancel them.
6. **Payload Codec** (`Payload_Codec__c` - Text, default blank):
   - The API name of a class that implements `PayloadCodec`. Use `ns.ClassName` for a namespaced class. The engine encodes author payloads with it at rest. Blank selects the identity codec. If the name is not a valid codec, every payload write throws, and a read of an encoded value throws (fail closed). See [docs/payload-codec.md](docs/payload-codec.md).
7. **Archive Enabled** (`Archive_Enabled__c` - Checkbox, default `false`):
   - **`true`**: `CleanupWorkflow` and `ArchiveWorkflow` archive each batch to the sink before they purge it.
   - **`false`**: `CleanupWorkflow` purges as before. `ArchiveWorkflow` does nothing. See [docs/archive.md](docs/archive.md).
8. **Archive Sink** (`Archive_Sink__c` - Text, default blank):
   - The API name of a class that implements `WorkflowArchiveSink`. Blank selects `BigObjectArchiveSink`. If the name is not a valid sink, the sweep stops before it purges (fail closed).
9. **Archive After Days** (`Archive_After_Days__c` - Number, default blank = `30`):
   - The default age for `ArchiveWorkflow`. The `archiveAfterDays` input overrides it.
10. **Strict Determinism** (`Strict_Determinism__c` - Checkbox, default `false`):
   - **`true`**: A step that makes a different routing decision when it runs again with the same inputs fails with `STEP_NON_DETERMINISM`. Each step run costs two SOQL queries. Use in development and staging. A deploy of the source sets it to off again. See [docs/strict-determinism.md](docs/strict-determinism.md).
   - **`false`**: No check and no cost.
11. **Step History Warn Threshold** (`Step_History_Warn_Threshold__c` - Number, default `5000`):
   - The engine writes a warning at this number of step rows on one instance. The dashboard shows a **LONG HISTORY** badge. Execution does not change. `0`: no warning. Max `10000`. When it is not below the ceiling, the engine uses half the ceiling. See [docs/step-history-guard.md](docs/step-history-guard.md).
12. **Step History Ceiling** (`Step_History_Ceiling__c` - Number, default `10000`):
   - The engine fails the instance at this number of step rows with `STEP_HISTORY_LIMIT`. Use Continue-As-New to start a new count. `0`: no ceiling. Max `10000`.
   - Cost: when one of the two checks is on, one SOQL (`COUNT()` with `LIMIT`) for each hop.
13. **Send Notifications** (`Send_Notifications__c` - Checkbox, default `true`):
   - **`true`**: The engine sends the Custom Notification that a waiting step requests with `StepResult.withNotification(...)`.
   - **`false`**: The engine sends no notification and writes no anchor row. A request that is already published is logged as `Skipped`. See [docs/approver-notifications.md](docs/approver-notifications.md).
14. **Publish Metrics Events** (`Publish_Metrics_Events__c` - Checkbox, default `false`):
   - **`true`**: Each watchdog sweep publishes a `Workflow_Metrics__e` engine-health snapshot. Cost: not more than 3 SOQL and 2 DML statements for each sweep. No new scheduled job. See [docs/workflow-metrics-event.md](docs/workflow-metrics-event.md).
   - **`false`**: No event and no cost.
15. **Async Capacity Thresholds** (`Async_Capacity_Thresholds__c` - Text, default `80,95`):
   - The System Doctor **Async Apex Capacity** thresholds in percent, as `warn,crit`. **Degraded** at warn, **Critical** at crit. Rule: 0 < warn < crit ≤ 100. Blank or text that is not valid uses `80,95`. See [docs/async-capacity.md](docs/async-capacity.md).
16. **Emergency Stop** (`Emergency_Stop__c` - Checkbox, default `false`):
   - **`true`**: All new starts park. In-flight instances continue. Clear it, and the next watchdog sweep sends the parked starts to the gate. The watchdog writes an `OperatorIntervention` log row for each change. See [docs/global-admission-brake.md](docs/global-admission-brake.md).
17. **Auto Brake On Capacity** (`Auto_Brake_On_Capacity__c` - Checkbox, default `false`):
   - **`true`**: New starts park while the async capacity status is **Critical** (item 15). **Unknown** does not park. Cost: +1 SOQL for each start transaction.
18. **Global Max Active Instances** (`Global_Max_Active_Instances__c` - Number, default blank):
   - Org-wide maximum of global slots for all definitions. A new start parks when the count is at this value. Blank, 0 or less: no ceiling. Children and Continue-As-New successors take no new slot. Cost: +1 SOQL for each start transaction.
19. **Auto Brake On Throttle** (`Auto_Brake_On_Throttle__c` - Checkbox, default `false`):
   - **`true`**: New starts park while the async capacity status is **Throttled** or **Critical**. It does not need item 17. **Unknown** does not park. Cost: +1 SOQL for each start transaction, shared with item 17.

### Architectural Trade-offs

| Metric / Aspect         | Dynamic Precise Scheduling (Default)                                     | Watchdog-Only (`Use_Dynamic_Scheduling__c = false`)                       |
| :---------------------- | :----------------------------------------------------------------------- | :------------------------------------------------------------------------ |
| **Precision**           | High-precision (down to the second).                                     | Delayed by up to the watchdog delay (e.g., 10 minutes).                   |
| **Latency**             | Low-latency (runs immediately at target time).                           | Coarse-grained polling latency.                                           |
| **Scheduled Job Slots** | Consumes 1 slot per active sleep/retry/timeout job (max 100 concurrent). | Consumes **0** scheduled job slots.                                       |
| **Limit Vulnerability** | Vulnerable to hitting the 100 scheduled jobs limit in high-volume orgs.  | Completely immune to the 100 scheduled jobs limit.                        |
| **Use Case**            | Low-volume, time-sensitive or interactive workflows.                     | High-volume, non-interactive batch or transactional processing workflows. |

---

## System Doctor (Dashboard Monitoring)

The Workflow Dashboard includes a **System Doctor** tab to monitor limits, check configuration settings, and audit watchdog health:

- **Readiness**: A read-only install check list at the top of the tab. It checks the `Default` engine config, the `Default` alert config, the `WorkflowEventTrigger` status, the watchdog chain, and the access of your user to the engine objects and fields. Each `Warn` and `Fail` names the missing item and the fix. See [docs/readiness.md](docs/readiness.md).
- **Watchdog Health**: `Running` means an active watchdog record exists; `Stopped` means none exists. Use **Watchdog Liveness** to see if sweeps occur.
- **Watchdog Liveness**: Shows the last complete sweep, the minutes since it, and a state: **Healthy** (green), **Stale** (red, more than 2 × the cadence since the last sweep) or **Unknown** (no sweep recorded). Each read calculates the state. A dead watchdog shows red. The next sweep shows green. The read also sends the stall alert if no other call sent it. See [docs/watchdog-liveness.md](docs/watchdog-liveness.md).
- **Schedule Health**: Lists each enabled schedule that is **Overdue** (red) or whose **Last fire failed** (orange), with the counts. Each read calculates the state. The panel shows a maximum of 50 schedules. See [docs/schedule-health.md](docs/schedule-health.md).
- **Bootstrap Action**: Includes an **Enqueue Watchdog** button to manually trigger and restart the Queueable chain if it ever halts (e.g., during major platform maintenance windows).
- **Async Apex Capacity**: The panel is read-only. It shows two metrics as percent used:
  - Daily async Apex executions (`System.OrgLimits` `DailyAsyncApexExecutions`, or the elastic limit when it is larger).
  - Pending executions / daily executions left. The panel reads only the job types that the daily limit charges. A non-batch job needs 1 execution, or 0 in `Processing`. A batch job needs 1 for each chunk that is left, plus 1. In `Processing`, its current chunk is not counted.
  - It also shows the flex queue (`Holding` / 100) and the job counts, with no status. Queueable jobs do not go into the flex queue.
  - Each metric is **Healthy**, **Degraded** (≥ warn, default 80%, of the daily limit or of the standard limit), **Throttled** (the standard limit is spent and the org runs on its elastic limit), **Critical** (≥ crit, default 95%) or **Unknown** (no limit, or a failed job read). When a metric is Critical, the panel shows a red **Chain handoff at risk** alert.
  - Cost: 1 SOQL for the read, no DML. The in-flight enqueue path does not call it. The global admission brake calls it when one of its capacity brakes is on. See [docs/async-capacity.md](docs/async-capacity.md).
- **Global Admission**: **Open** or **Braked**, with the reasons (emergency stop, async capacity critical or throttled, global ceiling reached), the controls, the global slots used and the number of starts that the brake parked. Max 3 SOQL, no DML. See [docs/global-admission-brake.md](docs/global-admission-brake.md).
- **Limits Auditing**: Displays active `CronTrigger` utilization (against the 100-job limit) and pending database sweeps (sleeping instances and step timeouts).
- **Platform Event Allocation**: One card for each Platform Event limit in the org `OrgLimits` map (`HourlyPublishedPlatformEvents`, `DailyDeliveredPlatformEvents`, `MonthlyPlatformEventsUsageEntitlement` and the standard-volume keys). Each card shows `used / limit` and the used percent. It also shows the remaining number, the remaining percent and a state: **Healthy** (green), **Warning** (orange, 80% or more) or **Critical** (red, 95% or more). The panel badge shows the worst state. At Warning or Critical, the panel shows the risk for each key type. A publish key can stop wake-ups. A delivery key affects only external subscribers. If the org has no key, the panel shows **Not available**. To change the thresholds, set **Platform Event Warning %** and **Platform Event Critical %** on the dashboard in App Builder. See [docs/platform-event-headroom.md](docs/platform-event-headroom.md).
- **Storage Footprint**: A strictly read-only, aggregate-only view of how much of the org's hard, billable data-storage allowance Revenant consumes and how fast it is growing. For each of the seven Revenant data objects (`Workflow_Instance__c`, `Workflow_Step_Execution__c`, `Workflow_Signal__c`, `Workflow_Log__c`, `Rate_Limit_State__c`, `Workflow_Pause_State__c`, `Workflow_Schedule__c`) it shows a live record count, an **estimated** storage size (record count × a standard ~2 KB/record estimate — labeled as an estimate), and **7-day and 30-day growth deltas** so operators can see acceleration, not just a static total. Offloaded large payloads are accounted separately as the summed byte volume of `ContentVersion` files that have the flag `Revenant_Payload_Offload__c` (real storage the record-count estimate misses). A user file is never counted, even with a title such as `Input_notes`. The panel does not count files that the engine wrote before this flag existed (see [ADR 0018](docs/adr/0018-storage-footprint-file-scope.md)). The combined estimate is expressed as a **percentage of the org's data-storage allowance** (via `System.OrgLimits` `DataStorageMB`) and flips the panel to a warning state once it crosses the operator-configurable `Storage_Warning_Threshold_Percent__c` threshold (default 75%). It writes no records, publishes no events, and enqueues no jobs.
  - **Measure → decide → purge:** this panel _measures_ the footprint and warns _before_ the org hits its storage wall. To _act_ on that signal, reclaim storage with `CleanupWorkflow` (purge of terminal instances, their logs and their offloaded documents), `WorkflowInstancePurge` (purge of selected instances, see [docs/instance-purge.md](docs/instance-purge.md)) or `ArchiveWorkflow` (archive before purge, see [docs/archive.md](docs/archive.md)). The panel is early-warning only; remediation stays with those workflows.
- **Rate Limits**: A read-only view of each `Rate_Limit_Config__mdt` key. It shows the capacity, the refill rate and the live token count. The count uses the same refill formula as `RateLimiter.acquire()`. The panel does not show the stored `Tokens_Remaining__c`.
  - **Throttling**: fewer than 1 token. The row shows the seconds until the next token. `acquire()` adds 0.5–1.5 s of jitter, so a sleeping step waits a little longer.
  - **Idle**: the key has no `Rate_Limit_State__c` row yet. The row shows full capacity.
  - **Available**: 1 token or more.
  - **Invalid config**: `acquire()` rejects the config (capacity less than 1, or refill rate 0 or less). A key with an invalid config shows Invalid config, also when the key has no state row yet.
  - The panel is read-only. It adds no SOQL to the orchestrator. It does not show state rows that have no config.

### Fleet Health

The **Fleet Health** button opens a read-only view. It shows one row for each definition that has instances in the window (1 hour, 24 hours or 7 days).

- **Counts:** the instances that started in the window. Started, completed (`Completed`, `ContinuedAsNew`), failed (`Failed`, `CompensationFailed`, `Compensated`, `Cancelled`) and in-flight (`Running`, `Suspended`, `Paused`, `Compensating`, `Cancelling`, `Pending`, `DefinitionChanged`). `CompensationFailed` is an active status, but the view counts it as failed.
- **Success rate:** completed ÷ (completed + failed). When the rate is less than the threshold (default 95%), the row shows a red **Below threshold** badge. Set the threshold in the view. The value stays until the page reloads.
- **Duration:** the average and the maximum of `Terminal_At__c` − `CreatedDate`, for the instances that finished in the window. The values come from the 2,000 instances of all definitions that finished last. When more instances finished, each duration shows **≈**. Active instances are not in the duration.
- **Deep link:** click a definition to open the instance list for that definition. The link clears the status, search and attribute filters.
- **Cost:** three queries each time the view loads. When more than 20,000 instances started in the window, the counts use the 20,000 newest instances and the view shows a note. The view writes no data. See [ADR 0004](docs/adr/0004-fleet-health-duration-sample.md).
- The System Doctor **Definition Health** panel counts by terminal time. Fleet Health counts by start time. Because of this, the numbers can be different.

---

## Production Scaling & Platform Event Subscriber Configuration

By default, Salesforce Platform Event triggers (like `WorkflowEventTrigger`) execute sequentially under the context of the **Automated Process** system user with a batch size of **2,000**. To scale throughput and ensure governor limit safety in high-volume environments, configure a **[PlatformEventSubscriberConfig](https://developer.salesforce.com/docs/atlas.en-us.platform_events.meta/platform_events/platform_events_ps_config.htm)** record for `WorkflowEventTrigger` via the Tooling or Metadata API.

### Key Tuning Parameters

1. **Parallel Subscriptions (Partitioning)**
   - **`NumPartitions`**: Scale throughput by setting this between `1` and `10` to process events concurrently in parallel execution streams.
   - **`PartitionKey`**: Set this to `Workflow_Instance_Id__c`. The platform hashes this key to distribute events across partitions, ensuring events for the _same_ workflow instance are processed sequentially (in-order) to prevent race conditions, while different instances run concurrently.

2. **Batch Size Tuning**
   - **`batchSize`**: Set a smaller chunk size (e.g., `50` or `100`) instead of the default `2,000`. This reduces the risk of hitting CPU time, heap, or SOQL limits within a single trigger execution block.

3. **Running User Context**
   - **`userId`**: Triggers delegate step execution to Queueable Apex (`WorkflowOrchestrator`). By default, these run under the `Automated Process` user. While `autoproc` can be assigned Named Credential/External Credential access using Anonymous Apex (`insert new PermissionSetAssignment(...)`), you can optionally specify a dedicated integration `userId` here to run the subscriber trigger and Queueables under a standard user context.

## Packaging Revenant

Revenant supports being packaged inside a Managed Package (1GP or 2GP) and installed in subscriber orgs. The engine resolves workflow and step classes dynamically across the namespace boundary.

### Global API (What Subscribers Can See)
A subscriber sees only `global` Apex. Revenant makes a small, frozen set of members `global`. The set is: the step and definition interfaces, `StepContext` and its accessor objects, `StepResult`, `RetryPolicy`, `WorkflowEngine` (`start`, `startOrGet`, `signal`, `cancel`), `WorkflowStatusRead.getStatus`, three Flow actions (Start, Signal, Get Workflow Status), `PayloadCodec`. It also has the archive API: `WorkflowArchiveSink`, the `WorkflowArchive` reads and `WorkflowArchiveRecord`. All other engine code is namespace-private.

Other APIs in this README (for example `getHistory`, `findInstances`, `RateLimiter`) work in the package namespace only. They are candidates for the global API. `withParent` stays namespace-private. For each member and the stability policy, see [docs/global-api.md](docs/global-api.md). For the decisions, see [ADR 0006](docs/adr/0006-frozen-global-api.md) and [ADR 0021](docs/adr/0021-global-codec-and-archive.md). To check an install, see [docs/packaging-smoke.md](docs/packaging-smoke.md).

### Class Resolution Model
- **Engine Namespace**: When Revenant is installed as a package, the engine executes in the package namespace (e.g. `revenant`).
- **Subscriber Namespace**: Subscriber workflows and steps can be defined locally (no namespace) or in their own namespace.
- **Identifier Serialization**: When starting a workflow, the engine saves the fully-qualified class name (e.g. `sub_ns.MyWorkflow` or `MyWorkflow` if unpackaged) in the database. When resolving step names, the engine automatically attempts to resolve them in the namespace of the parent workflow.

### Rules for Subscriber Workflow Names
To start a workflow defined in a subscriber org, always use its fully-qualified class name if the subscriber org has a namespace prefix:
- **Unpackaged subscriber org (no namespace)**: Start using the class name as-is: `WorkflowEngine.start('MyWorkflow', key, input);`
- **Subscriber org with a namespace (e.g. `sub`)**: Start using the namespace-qualified class name: `WorkflowEngine.start('sub.MyWorkflow', key, input);`

If the class name is not fully-qualified, the engine will search for it first in the package namespace, and then fall back to local/subscriber resolution. However, to ensure namespace-stable execution across all asynchronous boundaries, providing the fully-qualified name is highly recommended.

---

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT License ([LICENSE-MIT](LICENSE-MIT))

at your option.
