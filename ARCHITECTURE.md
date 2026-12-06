# RelayProof architecture

Design for the Codegeist release, 6 December 2026. The [SRS](RelayProof-SRS.md) owns product behavior and acceptance criteria. This document specifies component boundaries, failure semantics and the evidence required to qualify a deployment. Capacity figures below are budgets or calculations unless explicitly measured.

## One application per installation

A service owner previews two synthetic requests on a designated JSM Cloud test desk and explicitly approves their creation. The app records whether Jira accepted each request, whether the expected queue contained it, and whether its bound first-response SLA started. The owner changes or repairs the desk in Jira. Each rerun gets fresh issues. The verification record ties the baseline, changed and repaired pairs to a Jira change.

```mermaid
flowchart LR
  U[Admin in Jira Custom UI] -->|Forge bridge| R[Resolver]
  R --> S[Run and review service]
  A[Optional Rovo GET actions] -->|Authorized context and evidence only| V[Read operations]
  V --> S
  S --> D[Pure checkpoint and review rules]
  S --> J[Jira adapter]
  J -->|asUser| N[Jira and JSM Cloud]
  S --> P[SQL repository]
  P --> DB[(Forge SQL per installation)]
  M[Install event and scheduled maintenance] --> DB
```

The read operations in the diagram describe a capability boundary within the app. Node.js 22 functions, Custom UI and Forge SQL comprise the deployment. The browser drives short polls as the initiating agent. Closing it can interrupt observation. A resumed run uses its original deadline. The hourly function handles schema maintenance and expiry. It has no authority to send test tickets on a user's behalf.

| Owner | Contract | Substitution or failure |
| --- | --- | --- |
| [UI](ui/app.js) and [resolver](src/index.js) | UI sends IDs and intended action. Resolver derives actor and project from Forge context and validates inputs. | Another view can call the same authorized operations. Clear visible evidence on loss of access. |
| [Service](src/service.js) | Coordinates preview, admission, reconciliation, polling and review through injected Jira, storage and clock dependencies. | Fake those dependencies in tests. Keep all network effects outside verdict functions. |
| [Jira adapter](src/jira.js) | Converts native IDs, permissions, pagination, timestamps and errors into observations. | Independent queue and SLA reads preserve a successful checkpoint if its sibling fails. JQL matching is a diagnostic. |
| [Domain](src/domain.js) | Computes verdicts from observations and their timing. | Preserve the meaning of historical verdicts. Introduce a new evidence format or rule version before changing semantics. |
| [Repository](src/storage.js) | Owns parameterized statements, conditional transitions, migration order and bounded retention. | A replacement must pass the same concurrency, expiry and recovery tests on its real engine. |
| Optional Rovo planner | Reads accessible change context and saved tests, proposes an affected route and a control, and explains accessible evidence. | Remove its manifest entries independently. Ship after caller-permission and pilot checks. The manual picker exercises the same workflow. |

## Writes, ACID and partitions

Interpret “CAD” as CAP, the consistency, availability and partition-tolerance theorem. ACID describes database transactions. CAP concerns which guarantees a distributed operation can provide while nodes cannot communicate. RelayProof favors consistent dispatch decisions during a partition and makes missing observations visible. It makes no claim about the internal replication model of Jira or Forge. [Gilbert and Lynch](https://doi.org/10.1145/564585.564601) · [Forge SQL query policy](https://developer.atlassian.com/platform/forge/storage-reference/sql-query-policy/)

1. **Atomicity.** Both previews are inserted in one SQL statement after both payloads validate. Each approval ID is a run primary key. One conditional update admits one request. The winning invocation may send one create only after receiving confirmation of one affected row. Two Jira creates have separate outcomes. A partial pair remains visible.
2. **Consistency.** Admission checks the actor, project, enabled desk generation, current definition revision, expiry and linked change revision. The app enforces references explicitly because Forge SQL does not support foreign keys. Treat an absent prerequisite as unavailable. [Forge SQL limits](https://developer.atlassian.com/platform/forge/limits-sql/)
3. **Isolation.** A state and version predicate guards each progress write. Concurrent observers can race for a time-limited poll claim. A stale writer must reread the durable row. Require a hosted contention test of the joined admission update against simultaneous desk disable, retirement and change revision. A disable after successful admission can leave one request in flight.
4. **Durability.** Persist the approval, marker and admission before the external call. If SQL acknowledgement is lost, stop dispatch. If Jira accepts a request and its response or the subsequent SQL save is lost, reconcile using marker, reporter, project, request type and native issue identity. Zero, multiple or partially searched matches preserve uncertainty. A fresh human approval is a distinct write. End-to-end exactly-once delivery cannot be established across this boundary.

| Interruption | Decision on recovery |
| --- | --- |
| SQL unavailable during approval | Show a retryable storage error with correlation ID. Reread the same approval ID once storage returns. |
| Jira unavailable or throttled during observation | Respect Retry-After. Recheck permissions. If the valid observation window closes, return inconclusive for unresolved checkpoints. |
| Queue has multiple pages or JQL and queue disagree | Preserve timestamps and both observations. A negative requires one complete final page, confirmed issue visibility, dispatch at or after second 60 and response by second 65. |
| Permission revoked or actor changes | Reauthorize on every read including history and agent tools. Suppress inaccessible evidence and native links. |
| Database lost or installation restored | Disable dispatch until schema, desk and actor bindings have been revalidated. Reconcile any ambiguous restored approvals before allowing writes. Never replay old previews from backup. Validate recovery with the platform operator before promising an RPO or RTO. |

## Security and user experience

Jira and JSM requests run under the requesting user. Restrict writes to synthetic requests on the enabled desk. Render Jira text as text, validate all input IDs and field values against the selected desk, and use bound SQL parameters. A verified issue key and a current permission check precede disclosure. Treat Jira summaries and agent output as untrusted. Only human approval can reach dispatch. Keep tokens, raw ticket descriptions and unredacted JQL out of operational logs. Retain permitted evidence for 30 days and expire it on reads even if deletion lags. Native Jira requests follow the desk's own retention policy.

The comparison screen should show the changed checkpoint first, followed by the working control and each native issue link. Distinguish missing evidence, an observed failure, an expired result and an access restriction. Secure failure behavior is part of the product a judge should be able to test.

## Load envelope and operations

Installations have separate Forge SQL databases. Published limits include 150 DML requests/s, 62.5 seconds of aggregate query execution per minute and 1 GiB of production storage per installation. Jira separately enforces rate limits. Keep statement latency, storage volume and Jira call cost in the same capacity calculation. Event registrations have no direct relationship to simultaneous app use. [Forge SQL limits](https://developer.atlassian.com/platform/forge/limits-sql/) · [Jira rate limiting](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/)

- **Poll cost.** At the four-second nominal interval, 40 active individual runs imply about 10 poll invocations/s before latency and backoff. Up to three queue pages per observation alone could consume about 30 Jira calls/s at that cadence. This excludes authorization, SLA, change and diagnostic reads. Terminal runs should stop polling. Reuse the server's next eligible time. Under sustained throttling, propose bounded per-installation admission and jitter ordinary polls before increasing concurrency. Protect the final observation window and return inconclusive when it cannot be met.
- **Query shape.** Indexes support run ID, test catalog, expiry and latest evidence per change revision and test. Measure history sorted by admission time and Rovo lookup by issue ID on representative data. Add a matching index only if the measured plan warrants it. Keep bounded pages and avoid loading and reauthorizing a whole history for one changed row.
- **Expiry budget.** At 250 deletions per successful hourly maintenance pass, the scheduled path can drain at most 6,000 expired rows/day. Previews also consume rows. Measure stored bytes per run, daily arrivals, oldest expired row and purge lag. If arrival exceeds drain rate, use several bounded indexed batches within the maintenance deadline, or increase maintenance frequency within platform limits. Apply backpressure before storage exhaustion.
- **Operational signals.** Record correlation ID, latency, dependency, status, reason code and retries. Measure accepted creates, uncertain writes, reconciliation outcomes, 429 rates, SQL conflicts, late reads and inconclusive verdicts. Separate a correctly reported routing regression from an operational error. Review cost per completed pair and p95 latency per operation before advertising capacity.

## Change components without invalidating evidence

Keep the service, adapter and repository as modules within one deployable app. Introduce optional capabilities through read operations that can be disabled independently. Start extensibility testing with the same code and a second site's own request type, field options, queue and SLA.

For a persistence or evidence-format change, first deploy readers tolerant of old and new records. Add fields with safe defaults and append a numbered migration. Backfill in bounded, restartable batches only when needed. Switch writers after old rows and mixed versions pass tests. Retire a definition to stop new runs while preserving the snapshots already retained. Remove a storage field or required adapter only after old consumers, active runs and rollback readers no longer depend on it. An unavailable required adapter yields an explicit unavailable or inconclusive result. An optional integration can disappear without changing a historical verdict.

## Qualification before deployment claims

Two implementation details affect release claims. First, `visibleRuns` currently discards rejected per-run access checks. A throttled history lookup can therefore appear empty. Return a retryable or explicitly partial result on dependency failures, while continuing to hide inaccessible rows. Test a mixed batch of visible, denied and throttled records. Second, change readiness uses the latest admitted run per required test revision. Two independent approvals can supply those results. Label that view accordingly and use the persisted pair IDs when presenting a particular paired experiment.

| Exercise | Acceptance evidence |
| --- | --- |
| Hosted SQL concurrency and crash recovery | Race the same approval from multiple tabs, disable the desk during admission, and interrupt immediately before and after Jira create. At most one create attempt per approval. Ambiguity stays visible until uniquely reconciled. Record affected rows, correlation IDs and native issue keys. |
| Local load characterization | With simulated Jira and a fixed latency/error profile, ramp 1, 10 and 40 active runs, then a twofold burst. Count calls per run, p95 resolver latency, peak concurrency, retries, missed deadlines and duplicate writes. Include slow SQL, 429 with Retry-After and a disconnected browser. Reject false passes, false definitive failures and duplicate writes at every load. These levels are proposed test inputs. |
| Pilot load on Forge | Calibrate on an authorized test tenant with a small bounded concurrency. Record actual limits, access checks and latency; stop increasing load on sustained throttling. Publish only the successful measured envelope, including inconclusive rate and conditions. |
| Permission and version boundaries | Use two installations and different actors. Exercise cross-project IDs, revoked access, stale previews, prior row formats and component disablement. Require zero unauthorized disclosures and readable authorized history. |
| Operator acceptance | Install from the sharing link on an independent site. Complete the six-issue baseline, selective regression and repair. Compare the Rovo planner with the manual picker and enable it only after the permission and usefulness criteria pass. [SRS acceptance matrix](RelayProof-SRS.md) |

The manual path, repository and fixture suite exist in this checkout. Hosted SQL semantics, sustained throughput, restore behavior, independent installation and the Rovo integration require live evidence. A working six-issue demo and those qualification results define which claims can go into the submission.
