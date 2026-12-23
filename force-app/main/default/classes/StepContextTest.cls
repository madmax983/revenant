@IsTest
public class StepContextTest {
  // Fake SignalSource fixtures for the signal-surfacing tests below. Kept as
  // private inner classes because only this class's tests use them.
  private class FakeNameSource implements StepContext.SignalSource {
    private final List<StepContext.Signal> page;
    private final StepContext.Signal trueLatest;
    private final Boolean capped;
    private FakeNameSource(
      List<StepContext.Signal> page,
      StepContext.Signal trueLatest,
      Boolean capped
    ) {
      this.page = page;
      this.trueLatest = trueLatest;
      this.capped = capped;
    }
    /**
     * @description Returns the fixed (possibly partial) page regardless of name.
     * @param signalName The requested signal name (ignored by this double).
     * @return A clone of the configured page.
     */
    public List<StepContext.Signal> getPendingSignals(String signalName) {
      return page.clone();
    }
    /**
     * @description Returns the configured true-latest row regardless of name.
     * @param signalName The requested signal name (ignored by this double).
     * @return The configured latest signal.
     */
    public StepContext.Signal getLatestSignal(String signalName) {
      return trueLatest;
    }
    /**
     * @description Reports the configured capped flag.
     * @return The configured capped value.
     */
    public Boolean readWasCapped() {
      return capped;
    }
  }

  private class ClaimingFakeSource implements StepContext.SignalSource {
    private final List<StepContext.Signal> allRows;
    private final Set<Id> claimed = new Set<Id>();
    private ClaimingFakeSource(List<StepContext.Signal> allRows) {
      this.allRows = allRows;
    }
    /**
     * @description Returns unclaimed rows matching the name (or all when blank),
     * claiming each returned row so a later read no longer sees it.
     * @param signalName The signal name to match, or blank for all.
     * @return The matching, newly-claimed rows.
     */
    public List<StepContext.Signal> getPendingSignals(String signalName) {
      List<StepContext.Signal> out = new List<StepContext.Signal>();
      for (StepContext.Signal s : allRows) {
        if (claimed.contains(s.signalId)) {
          continue;
        }
        if (
          String.isBlank(signalName) ||
          (s.name != null && s.name.equalsIgnoreCase(signalName))
        ) {
          out.add(s);
          claimed.add(s.signalId); // claim on read, leaving the Received view
        }
      }
      return out;
    }
    /**
     * @description Returns the newest still-unclaimed row matching the name.
     * @param signalName The signal name to match.
     * @return The latest unclaimed matching row, or null when none remain.
     */
    public StepContext.Signal getLatestSignal(String signalName) {
      StepContext.Signal latest = null;
      for (StepContext.Signal s : allRows) {
        if (claimed.contains(s.signalId)) {
          continue;
        }
        if (s.name != null && s.name.equalsIgnoreCase(signalName)) {
          latest = s;
        }
      }
      return latest;
    }
    /**
     * @description Always models a budget-truncated read.
     * @return Always true.
     */
    public Boolean readWasCapped() {
      return true;
    }
  }

  @IsTest
  static void testConstructorAndProperties() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .inputJson('{"input": 1}')
        .previousStepOutput('{"prev": 2}')
        .stepStateJson('{"state": 3}')
        .workflowInputJson('{"wfInput": 4}')
        .build();

      System.assertEquals(dummyInstanceId, ctx.workflowInstanceId);
      System.assertEquals('TestWorkflow', ctx.workflowName);
      System.assertEquals('TestStep', ctx.stepName);
      System.assertEquals('{"input": 1}', ctx.inputJson);
      System.assertEquals('{"prev": 2}', ctx.previousStepOutput);
      System.assertEquals('{"state": 3}', ctx.stepStateJson);
      System.assertEquals('{"wfInput": 4}', ctx.workflowInputJson);
      System.assertEquals(1, ctx.workflowVersion);
    }
  }

  @IsTest
  static void testConstructorWithVersion() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .inputJson('{"input": 1}')
        .previousStepOutput('{"prev": 2}')
        .stepStateJson('{"state": 3}')
        .workflowInputJson('{"wfInput": 4}')
        .workflowVersion(3)
        .build();

      System.assertEquals(dummyInstanceId, ctx.workflowInstanceId);
      System.assertEquals('TestWorkflow', ctx.workflowName);
      System.assertEquals('TestStep', ctx.stepName);
      System.assertEquals('{"input": 1}', ctx.inputJson);
      System.assertEquals('{"prev": 2}', ctx.previousStepOutput);
      System.assertEquals('{"state": 3}', ctx.stepStateJson);
      System.assertEquals('{"wfInput": 4}', ctx.workflowInputJson);
      System.assertEquals(3, ctx.workflowVersion);
    }
  }

  @IsTest
  static void testShouldYieldNormalConditions() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .build();

      // Under normal test execution conditions, limits should not be exceeded
      System.assertEquals(
        false,
        ctx.shouldYield(),
        'shouldYield should be false under normal conditions'
      );
    }
  }

  @IsTest
  static void testShouldYieldQueryRowsThresholdExceeded() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .build();

      // Set mock to trigger SOQL query row limits checking logic
      StepGovernor.mockQueryRowsFraction = 0.81;
      System.assertEquals(
        true,
        ctx.shouldYield(),
        'shouldYield should return true when query rows exceed 80%'
      );

      StepGovernor.mockQueryRowsFraction = 0.80;
      System.assertEquals(
        false,
        ctx.shouldYield(),
        'shouldYield should return false when query rows are exactly 80%'
      );

      StepGovernor.mockQueryRowsFraction = 0.79;
      System.assertEquals(
        false,
        ctx.shouldYield(),
        'shouldYield should return false when query rows are below 80%'
      );
    }
  }

  @IsTest
  static void testShouldYieldAsyncApexExecutionsLimit() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .build();

      // Set mock fraction above 80%
      StepGovernor.mockAsyncExecutionsFraction = 0.81;
      System.assertEquals(
        true,
        ctx.shouldYield(),
        'shouldYield should return true when async executions exceed 80%'
      );

      // Set mock fraction at 80%
      StepGovernor.mockAsyncExecutionsFraction = 0.80;
      System.assertEquals(
        false,
        ctx.shouldYield(),
        'shouldYield should return false when async executions are exactly 80%'
      );

      // Set mock fraction below 80%
      StepGovernor.mockAsyncExecutionsFraction = 0.79;
      System.assertEquals(
        false,
        ctx.shouldYield(),
        'shouldYield should return false when async executions are below 80%'
      );

      // Reset
      StepGovernor.mockAsyncExecutionsFraction = null;
    }
  }

  @IsTest
  static void asyncFractionUsesTheElasticLimitOnlyWhenItIsLarger() {
    // Issue #341: a yield above the standard limit adds a job to the throttled
    // queue, so the elastic limit is the base.
    Assert.areEqual(0.5d, StepGovernor.dailyAsyncFraction(1000, 1000, 2000));
    for (Integer elastic : new List<Integer>{ null, 0, 1000 }) {
      Assert.areEqual(
        0.9d,
        StepGovernor.dailyAsyncFraction(900, 1000, elastic),
        'Elastic ' + elastic
      );
    }
    Assert.isNull(StepGovernor.dailyAsyncFraction(5, 0, null), 'No limit');
  }

  // --- Inbound signal payload accessors (issue #11) ---

  @IsTest
  static void testNoPendingSignalsReturnsCleanEmptyResult() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      // Construct via the Builder (no signals supplied).
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .build();

      System.assertEquals(
        0,
        ctx.signals().getSignals().size(),
        'getSignals() must return an empty (never null) list when none pending'
      );
      System.assertEquals(
        0,
        ctx.signals().getSignals('Anything').size(),
        'getSignals(name) must return an empty list when none pending'
      );
      System.assertEquals(
        false,
        ctx.signals().hasSignal('Anything'),
        'hasSignal must be false when none pending'
      );

      StepContext.Signal sig = ctx.signals().getSignal('Anything');
      System.assertNotEquals(
        null,
        sig,
        'getSignal must never return null (clean empty result)'
      );
      System.assertEquals(
        false,
        sig.isPresent(),
        'Empty signal must report isPresent() == false'
      );
      System.assertEquals(
        null,
        sig.payload,
        'Empty signal payload must be null, not a null-deref hazard'
      );
    }
  }

  @IsTest
  static void testPendingSignalsExposedInArrivalOrder() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      List<StepContext.Signal> pending = new List<StepContext.Signal>{
        new StepContext.Signal(null, 'First', '{"n":1}'),
        new StepContext.Signal(null, 'Second', '{"n":2}'),
        new StepContext.Signal(null, 'First', '{"n":3}')
      };
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .pendingSignals(pending)
        .build();

      List<StepContext.Signal> all = ctx.signals().getSignals();
      System.assertEquals(3, all.size(), 'All pending signals must be exposed');
      System.assertEquals('First', all[0].name);
      System.assertEquals('{"n":1}', all[0].payload);
      System.assertEquals('Second', all[1].name);
      System.assertEquals('First', all[2].name);
    }
  }

  @IsTest
  static void testGetSignalReturnsMostRecentMatchingName() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      List<StepContext.Signal> pending = new List<StepContext.Signal>{
        new StepContext.Signal(null, 'Approval', '{"approved":true}'),
        new StepContext.Signal(null, 'Other', '{"x":1}'),
        new StepContext.Signal(null, 'Approval', '{"approved":false}')
      };
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .pendingSignals(pending)
        .build();

      StepContext.Signal latest = ctx.signals().getSignal('Approval');
      System.assertEquals(true, latest.isPresent());
      System.assertEquals(
        '{"approved":false}',
        latest.payload,
        'getSignal must return the most recent (last-arriving) signal of that name'
      );

      List<StepContext.Signal> approvals = ctx.signals().getSignals('Approval');
      System.assertEquals(2, approvals.size());
      System.assertEquals(true, ctx.signals().hasSignal('Approval'));
      System.assertEquals(false, ctx.signals().hasSignal('Nope'));
    }
  }

  @IsTest
  static void testConsumedSignalIdsTracksObservedNamesOnly() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Workflow_Instance__c inst = new Workflow_Instance__c(
        Workflow_Name__c = 'X',
        Status__c = 'Running'
      );
      insert inst;

      Workflow_Signal__c sA = new Workflow_Signal__c(
        Workflow_Instance__c = inst.Id,
        Signal_Name__c = 'Approval',
        Payload__c = '{"approved":false}',
        Status__c = 'Received'
      );
      Workflow_Signal__c sB = new Workflow_Signal__c(
        Workflow_Instance__c = inst.Id,
        Signal_Name__c = 'Other',
        Payload__c = '{"x":1}',
        Status__c = 'Received'
      );
      insert new List<Workflow_Signal__c>{ sA, sB };

      List<StepContext.Signal> pending = new List<StepContext.Signal>{
        new StepContext.Signal(sA.Id, 'Approval', sA.Payload__c),
        new StepContext.Signal(sB.Id, 'Other', sB.Payload__c)
      };
      StepContext ctx = new StepContext.Builder()
        .instanceId(inst.Id)
        .workflowName('X')
        .stepName('Step')
        .pendingSignals(pending)
        .build();

      // Before observing anything, nothing is consumable.
      System.assertEquals(
        0,
        ctx.signals().getConsumedSignalIds().size(),
        'Nothing is consumed until observed'
      );

      // Observe only the "Approval" name.
      ctx.signals().getSignal('Approval');
      Set<Id> consumed = ctx.signals().getConsumedSignalIds();
      System.assertEquals(
        1,
        consumed.size(),
        'Only observed signal names should be consumable'
      );
      System.assert(
        consumed.contains(sA.Id),
        'Observed Approval signal must be consumable'
      );
      System.assert(
        !consumed.contains(sB.Id),
        'Unobserved Other signal must NOT be consumed'
      );
    }
  }

  @IsTest
  static void testGetSignalsAllMarksEverythingObserved() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Workflow_Instance__c inst = new Workflow_Instance__c(
        Workflow_Name__c = 'X',
        Status__c = 'Running'
      );
      insert inst;

      Workflow_Signal__c sA = new Workflow_Signal__c(
        Workflow_Instance__c = inst.Id,
        Signal_Name__c = 'A',
        Payload__c = 'a',
        Status__c = 'Received'
      );
      Workflow_Signal__c sB = new Workflow_Signal__c(
        Workflow_Instance__c = inst.Id,
        Signal_Name__c = 'B',
        Payload__c = 'b',
        Status__c = 'Received'
      );
      insert new List<Workflow_Signal__c>{ sA, sB };

      List<StepContext.Signal> pending = new List<StepContext.Signal>{
        new StepContext.Signal(sA.Id, 'A', 'a'),
        new StepContext.Signal(sB.Id, 'B', 'b')
      };
      StepContext ctx = new StepContext.Builder()
        .instanceId(inst.Id)
        .workflowName('X')
        .stepName('Step')
        .pendingSignals(pending)
        .build();

      // Reading the full list observes every pending signal.
      ctx.signals().getSignals();
      System.assertEquals(
        2,
        ctx.signals().getConsumedSignalIds().size(),
        'getSignals() (all) must mark every pending signal observed'
      );
    }
  }

  @IsTest
  static void testBlankNamedLookupMatchesNothing() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      List<StepContext.Signal> pending = new List<StepContext.Signal>{
        new StepContext.Signal(null, 'Real', '{"v":1}')
      };
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('TestWorkflow')
        .stepName('TestStep')
        .pendingSignals(pending)
        .build();

      // A blank/null name must never fall through to the unscoped (all) query and
      // must not mark unrelated signals observed/consumable.
      System.assertEquals(false, ctx.signals().getSignal('').isPresent());
      System.assertEquals(false, ctx.signals().getSignal(null).isPresent());
      System.assertEquals(false, ctx.signals().hasSignal(''));
      System.assertEquals(0, ctx.signals().getSignals('').size());
      System.assertEquals(
        0,
        ctx.signals().getConsumedSignalIds().size(),
        'A blank named lookup must not mark any signal consumable'
      );
    }
  }

  // A SignalSource test double whose named list read returns only the oldest
  // page (and reports capped/uncapped on demand), while getLatestSignal always
  // returns the true most-recent row -- mirroring a row-budget-truncated read.
  @IsTest
  static void testGetSignalUsesTrueLatestWhenListReadCapped() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      // Oldest partial page for 'Evt' (budget-truncated); the true most-recent
      // 'Evt' row is NOT in this page.
      List<StepContext.Signal> oldestPage = new List<StepContext.Signal>{
        new StepContext.Signal(null, 'Evt', '{"seq":1}')
          .withCreatedDate(DateTime.now().addMinutes(-5)),
        new StepContext.Signal(null, 'Evt', '{"seq":2}')
          .withCreatedDate(DateTime.now().addMinutes(-4))
      };
      StepContext.Signal trueLatest = new StepContext.Signal(
          null,
          'Evt',
          '{"seq":99}'
        )
        .withCreatedDate(DateTime.now());
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('W')
        .stepName('S')
        .signalSource(
          (StepContext.SignalSource) new FakeNameSource(
            oldestPage,
            trueLatest,
            true
          )
        )
        .build();

      // Read the (capped) list first; this populates the partial per-name cache.
      System.assertEquals(2, ctx.signals().getSignals('Evt').size());

      // A subsequent latest lookup must NOT return the last row of the partial
      // page ({"seq":2}); it must reflect the true most-recent pending signal.
      StepContext.Signal latest = ctx.signals().getSignal('Evt');
      System.assertEquals(true, latest.isPresent());
      System.assertEquals(
        '{"seq":99}',
        latest.payload,
        'getSignal after a capped getSignals must return the true latest, not the partial page tail'
      );
    }
  }

  @IsTest
  static void testGetSignalRecoversClaimedPageWhenSourceSeesNoneAfterCap() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      // A capped page whose rows this branch already claimed (Processing); the
      // source now sees no still-Received rows of this name, so getLatestSignal
      // returns null. The branch still owns the rows, so getSignal must not report
      // a false absence (which would strand a suspend-on-absent branch).
      List<StepContext.Signal> claimedPage = new List<StepContext.Signal>{
        new StepContext.Signal(null, 'Foo', '{"seq":1}')
          .withCreatedDate(DateTime.now().addMinutes(-2))
          .asClaimed(),
        new StepContext.Signal(null, 'Foo', '{"seq":2}')
          .withCreatedDate(DateTime.now().addMinutes(-1))
          .asClaimed()
      };
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('W')
        .stepName('S')
        .signalSource(
          (StepContext.SignalSource) new FakeNameSource(claimedPage, null, true)
        )
        .build();

      System.assertEquals(2, ctx.signals().getSignals('Foo').size());

      StepContext.Signal latest = ctx.signals().getSignal('Foo');
      System.assertEquals(
        true,
        latest.isPresent(),
        'A fully-claimed capped name must not be reported absent'
      );
      System.assertEquals(
        '{"seq":2}',
        latest.payload,
        'getSignal must recover the newest claimed row from the cached page'
      );
    }
  }

  @IsTest
  static void testGetSignalUsesListTailWhenListReadComplete() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      // A complete (uncapped) list: its last element IS the true latest, so the
      // cached list is trusted and getLatestSignal must NOT override it.
      List<StepContext.Signal> fullList = new List<StepContext.Signal>{
        new StepContext.Signal(null, 'Evt', '{"seq":1}')
          .withCreatedDate(DateTime.now().addMinutes(-2)),
        new StepContext.Signal(null, 'Evt', '{"seq":2}')
          .withCreatedDate(DateTime.now().addMinutes(-1))
      };
      // trueLatest differs so a regression that always consults the source fails.
      StepContext.Signal sentinel = new StepContext.Signal(
          null,
          'Evt',
          '{"seq":99}'
        )
        .withCreatedDate(DateTime.now());
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('W')
        .stepName('S')
        .signalSource(
          (StepContext.SignalSource) new FakeNameSource(
            fullList,
            sentinel,
            false
          )
        )
        .build();

      System.assertEquals(2, ctx.signals().getSignals('Evt').size());
      StepContext.Signal latest = ctx.signals().getSignal('Evt');
      System.assertEquals(
        '{"seq":2}',
        latest.payload,
        'getSignal after a complete getSignals must reuse the cached list tail, not re-query'
      );
    }
  }

  @IsTest
  static void testNamedLookupFallsThroughWhenFullListReadCapped() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      // A capped unscoped read sees only a partial page (e.g. a Noise backlog)
      // that does NOT contain 'Important', while the source can still resolve the
      // true latest 'Important' row.
      List<StepContext.Signal> partialAll = new List<StepContext.Signal>{
        new StepContext.Signal(null, 'Noise', '{"n":1}')
          .withCreatedDate(DateTime.now().addMinutes(-3)),
        new StepContext.Signal(null, 'Noise', '{"n":2}')
          .withCreatedDate(DateTime.now().addMinutes(-2))
      };
      StepContext.Signal important = new StepContext.Signal(
          null,
          'Important',
          '{"go":true}'
        )
        .withCreatedDate(DateTime.now());
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('W')
        .stepName('S')
        .signalSource(
          (StepContext.SignalSource) new FakeNameSource(
            partialAll,
            important,
            true
          )
        )
        .build();

      // Unscoped read caps and only sees the Noise page.
      System.assertEquals(2, ctx.signals().getSignals().size());

      // A named latest lookup must NOT be answered from the partial full-list
      // cache (which would report 'Important' absent); it must reflect the true
      // pending signal so the step does not suspend and strand.
      System.assertEquals(
        true,
        ctx.signals().hasSignal('Important'),
        'hasSignal after a capped full-list read must not falsely report absence'
      );
      System.assertEquals(
        '{"go":true}',
        ctx.signals().getSignal('Important').payload
      );
    }
  }

  @IsTest
  static void testCachedNamedLookupIsCaseInsensitive() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      List<StepContext.Signal> pending = new List<StepContext.Signal>{
        new StepContext.Signal(null, 'Approve:Order', '{"ok":true}')
          .withCreatedDate(DateTime.now())
      };
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('W')
        .stepName('S')
        .pendingSignals(pending)
        .build();

      // Load the full list first (in-memory allLoaded path), then probe the name
      // with different casing. The source SOQL and lower-cased caches match names
      // case-insensitively, so the in-memory path must too -- a case-only mismatch
      // must not make an already-delivered signal look absent.
      ctx.signals().getSignals();
      System.assertEquals(
        true,
        ctx.signals().hasSignal('approve:order'),
        'Cached named lookup must match case-insensitively'
      );
      System.assertEquals(
        '{"ok":true}',
        ctx.signals().getSignal('APPROVE:ORDER').payload
      );
      System.assertEquals(1, ctx.signals().getSignals('approve:ORDER').size());
    }
  }

  // Simulates a parallel claiming source: a read 'claims' the rows it returns so
  // they leave the still-Received view, and a later read no longer sees them.
  // readWasCapped() is fixed true to model a budget-truncated read.
  @IsTest
  static void testNamedListIncludesClaimedRowsFromCappedFullRead() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      String prefix = Workflow_Signal__c.SObjectType.getDescribe(
          SObjectDescribeOptions.DEFERRED
        )
        .getKeyPrefix();
      List<StepContext.Signal> allRows = new List<StepContext.Signal>{
        new StepContext.Signal(prefix + '000000000001', 'Foo', '{"f":1}')
          .withCreatedDate(DateTime.now().addMinutes(-2)),
        new StepContext.Signal(prefix + '000000000002', 'Bar', '{"b":1}')
          .withCreatedDate(DateTime.now().addMinutes(-1))
      };
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('W')
        .stepName('S')
        .signalSource(
          (StepContext.SignalSource) new ClaimingFakeSource(allRows)
        )
        .build();

      // Capped full read claims both rows and marks them for consumption.
      System.assertEquals(2, ctx.signals().getSignals().size());

      // 'Foo' was claimed out of the Received view by the full read, but this
      // branch owns it and already marked it -- it must still appear in the named
      // list, or the step would consume it without ever handling the payload.
      List<StepContext.Signal> foos = ctx.signals().getSignals('Foo');
      System.assertEquals(
        1,
        foos.size(),
        'A row claimed by a capped full read must remain in the named list'
      );
      System.assertEquals('{"f":1}', foos[0].payload);
    }
  }

  @IsTest
  static void testLatestMergeUsesIdTieBreakOnEqualTimestamp() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id dummyInstanceId = TestIdFactory.generate(Organization.SObjectType);
      DateTime ts = DateTime.now();
      String prefix = Workflow_Signal__c.SObjectType.getDescribe(
          SObjectDescribeOptions.DEFERRED
        )
        .getKeyPrefix();
      // Capped page row (claimed) shares the timestamp with the source's latest
      // but has a LOWER id, so the source row is the true latest (Id DESC).
      List<StepContext.Signal> page = new List<StepContext.Signal>{
        new StepContext.Signal(prefix + '000000000002', 'Foo', '{"seq":2}')
          .withCreatedDate(ts)
          .asClaimed()
      };
      StepContext.Signal sourceLatest = new StepContext.Signal(
          prefix + '000000000003',
          'Foo',
          '{"seq":3}'
        )
        .withCreatedDate(ts);
      StepContext ctx = new StepContext.Builder()
        .instanceId(dummyInstanceId)
        .workflowName('W')
        .stepName('S')
        .signalSource(
          (StepContext.SignalSource) new FakeNameSource(
            page,
            sourceLatest,
            true
          )
        )
        .build();

      ctx.signals().getSignals('Foo');
      StepContext.Signal latest = ctx.signals().getSignal('Foo');
      System.assertEquals(
        '{"seq":3}',
        latest.payload,
        'On equal CreatedDate the higher-Id source row is the true latest, not the cached page row'
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Idempotency key (issue #2)
  // ---------------------------------------------------------------------------

  @IsTest
  static void testIdempotencyKeyIsNonBlankAndStableAcrossAttempts() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      // Two contexts for the SAME logical (instance, step) but representing
      // different attempts: different previous output, step state, workflow
      // input, and even workflow version. A transient RetryPolicy retry, an
      // operator re-drive (#1), and an at-least-once Workflow_Event__e resume all
      // re-build a context like this -> the key must be identical every time.
      Id instanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext attemptA = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('StepA')
        .inputJson('{"input":1}')
        .workflowInputJson('{"wf":1}')
        .build();
      StepContext attemptB = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('StepA')
        .inputJson('{"input":1}')
        .previousStepOutput('{"prev":"changed"}')
        .stepStateJson('{"state":"changed"}')
        .workflowInputJson('{"wf":1}')
        .workflowVersion(9)
        .build();

      System.assert(
        String.isNotBlank(attemptA.idempotencyKey),
        'idempotencyKey must be exposed and non-blank inside execute()'
      );
      System.assertEquals(
        attemptA.idempotencyKey,
        attemptB.idempotencyKey,
        'idempotencyKey must be stable across retries/re-drives of the same logical (instance, step)'
      );
    }
  }

  @IsTest
  static void testIdempotencyKeyDistinctPerStep() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Id instanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext stepA = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('StepA')
        .build();
      StepContext stepB = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('StepB')
        .build();
      System.assertNotEquals(
        stepA.idempotencyKey,
        stepB.idempotencyKey,
        'Two different steps in one instance must observe different keys'
      );
    }
  }

  @IsTest
  static void testIdempotencyKeyDistinctPerInstance() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      // The same step name across two different instances (e.g. two parallel
      // fan-out branch instances with different Parent_Instance__c, or the same
      // step in two separate runs) must observe different keys.
      StepContext branchOne = new StepContext.Builder()
        .instanceId(TestIdFactory.generate(Organization.SObjectType))
        .workflowName('WF')
        .stepName('StepA')
        .build();
      StepContext branchTwo = new StepContext.Builder()
        .instanceId(TestIdFactory.generate(Organization.SObjectType))
        .workflowName('WF')
        .stepName('StepA')
        .build();
      System.assertNotEquals(
        branchOne.idempotencyKey,
        branchTwo.idempotencyKey,
        'The same step in two different instances must observe different keys'
      );
    }
  }

  @IsTest
  static void testIdempotencyKeyCompensateDistinctAndStable() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      // The engine builds a compensate() context with stepName "<step>_Compensate"
      // (see WorkflowCompensationRunner.runCompensationStep). So the compensation key is
      // distinct from the forward execution key yet stable across compensation
      // retries.
      Id instanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext forward = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('ChargeStep')
        .build();
      StepContext compensate = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('ChargeStep_Compensate')
        .build();
      StepContext compensateRetry = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('ChargeStep_Compensate')
        .inputJson('{"different":"state"}')
        .build();

      System.assertNotEquals(
        forward.idempotencyKey,
        compensate.idempotencyKey,
        'compensate() must observe a key distinct from the forward execution key'
      );
      System.assertEquals(
        compensate.idempotencyKey,
        compensateRetry.idempotencyKey,
        'compensate() key must be stable across compensation retries'
      );
    }
  }

  @IsTest
  static void testIdempotencyKeyDistinctPerVisit() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      // When a workflow loops back to the same step in the same instance, each
      // completed visit must observe a different key so distinct side effects are
      // not wrongly deduped; the engine supplies an incrementing visit sequence.
      Id instanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext visitZero = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('PollStep')
        .build();
      StepContext visitOne = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('PollStep')
        .stepVisit(1)
        .build();
      // A retry/re-drive/resume of the SAME visit rebuilds the context with the
      // same visit sequence even though other state differs.
      StepContext visitOneRetry = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('PollStep')
        .inputJson('{"changed":true}')
        .stepVisit(1)
        .build();

      System.assertNotEquals(
        visitZero.idempotencyKey,
        visitOne.idempotencyKey,
        'Two different completed visits of the same step must observe different keys'
      );
      System.assertEquals(
        visitOne.idempotencyKey,
        visitOneRetry.idempotencyKey,
        'Retries/re-drives of the same visit must observe the identical key'
      );
    }
  }

  @IsTest
  static void testIdempotencyKeyDefaultVisitMatchesExplicitZero() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      // The additive visit param defaults to 0, so the 8-arg constructor and the
      // 9-arg constructor with stepVisit=0 must yield the identical key.
      Id instanceId = TestIdFactory.generate(Organization.SObjectType);
      StepContext defaulted = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('StepA')
        .build();
      StepContext explicitZero = new StepContext.Builder()
        .instanceId(instanceId)
        .workflowName('WF')
        .stepName('StepA')
        .stepVisit(0)
        .build();
      System.assertEquals(
        defaulted.idempotencyKey,
        explicitZero.idempotencyKey,
        'Default visit (0) must match an explicit stepVisit of 0'
      );
    }
  }

  @IsTest
  static void testPreviousRunAtNullByDefault() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      StepContext ctx = new StepContext.Builder()
        .instanceId(TestIdFactory.generate(Organization.SObjectType))
        .workflowName('WF')
        .stepName('StepA')
        .build();
      System.assertNotEquals(null, ctx, 'Context should be constructed');
      System.assertEquals(
        null,
        ctx.previousRunAt,
        'Non-continuation context must have null previousRunAt'
      );
    }
  }

  @IsTest
  static void testPreviousRunAtSetViaFullConstructor() {
    System.runAs(new User(Id = UserInfo.getUserId())) {
      Datetime ts = Datetime.now().addMinutes(-5);
      StepContext ctx = new StepContext.Builder()
        .instanceId(TestIdFactory.generate(Organization.SObjectType))
        .workflowName('WF')
        .stepName('StepA')
        .previousRunAt(ts)
        .build();
      System.assertEquals(
        ts,
        ctx.previousRunAt,
        'previousRunAt should match the value passed to the full constructor'
      );
    }
  }
}
