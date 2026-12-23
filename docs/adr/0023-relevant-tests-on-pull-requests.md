# ADR 0023: Relevant Apex tests on pull requests

- Status: Trial
- Date: 2026-12-23
- Issue: #342

## Context

A labelled pull request ran every local Apex test. The tests took 35 of 37 minutes. The full deploy took 82 seconds. The Salesforce test level `RunRelevantTests` (beta since Spring '26) runs only the tests that relate to the components in a deployment.

## Decision

1. A labelled pull request that changes only Apex (and LWC) runs the relevant tests. Any other labelled pull request runs all tests.
2. Such a run first deploys every package folder as it is in the base commit, without tests. The shared CI org can hold the classes of another pull request, or an old `main`.
3. A second deployment holds only the change and uses `RunRelevantTests`. It is a dry run, so the org keeps the base.
4. The order matters. Salesforce drops a class from the selection when the org already has the same class. The first trial deployed the change before step 3, and Salesforce selected 0 tests.
5. A run that selects no test, or that finds a class unchanged in the org, deploys the change and runs all tests.
6. The nightly run on `main` runs all tests. It is the only gate for the 85% org-wide coverage.

## Consequences

- A test that the platform does not relate to a change can fail on `main` and not on the pull request. The nightly run finds it, at most a day later.
- GitHub disables a scheduled workflow after 60 days with no repository activity. Then the coverage gate stops, and the pull request label does nothing. Enable the workflow again in the Actions tab.
- Rejected: deploy only the change and skip the deploy of the base. It saves about 80 seconds, but it tests against whatever the shared org holds.
- Rejected: map tests to classes by name in our own script. Many engine tests cover many classes.
