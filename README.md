# RelayProof

RelayProof helps Jira Service Management (JSM) Cloud administrators check whether requests reach the right queue and start the expected SLA after a configuration change.

The Forge app creates approved synthetic requests on a designated test desk and records what Jira reports. Administrators can compare results from before a change, after the change, and after a repair.

## The problem

A request can exist in Jira and still be missing from the queue a team watches. Its SLA may start even when it never appears in that queue. RelayProof gives service owners a repeatable way to check those outcomes after changing a queue filter or related configuration.

Atlassian documents a Jira Service Management Cloud case where open requests appear in search but the project's open queues are empty. One cause is a resolution explicitly named `Unresolved`. Jira treats that value as a set resolution, while the queue filter expects the resolution field to be empty, so the requests stay out of the queue. [Atlassian Support: project queues are empty](https://support.atlassian.com/jira/kb/project-queues-in-jira-service-management-are-empty-and-not-showing-any-open-tickets/)

Atlassian also documents cases where a configured SLA does not appear on an issue, including when the issue does not match the SLA goal's JQL. These are separate failure modes. RelayProof checks queue membership and SLA start separately so an administrator can see which part of the handoff needs attention. [Atlassian Support: SLAs are not displayed](https://support.atlassian.com/jira/kb/slas-configured-in-the-service-project-are-not-displayed-on-the-issues/)

The walkthrough below exercises a queue filter that excludes one severity option. It uses fresh synthetic requests to check the same queue and SLA boundaries; it does not reproduce the resolution-field case.

RelayProof checks each approved request in three places:

1. **Request creation:** Did Jira return the identity of the synthetic request?
2. **Queue membership:** Did the expected queue return it within the observation window?
3. **SLA start:** Did JSM record a qualifying start for the selected SLA metric?

RelayProof also checks the queue's JQL and records that result and its timing separately. Finding a request in a queue does not establish that an agent read or responded to it.

## Current status

The checkout contains the manual Forge workflow, fixture tests and a Custom UI build. The Forge app ID in the manifest is a placeholder. The app still needs a live deployment, the six-request JSM walkthrough and installation by an independent administrator. The local tests use fixtures.

The manifest does not currently expose Rovo or MCP modules. Rovo read handlers exist in the code. The [SRS](RelayProof-SRS.md) defines the permission and evaluation checks required before enabling them.

## What a service owner can do

- Check access, queues, request-type fields and an SLA reference before enabling a test desk.
- Save a test with synthetic inputs, an expected queue and an SLA. Duplicate it to exercise a different routing option.
- Preview the inputs, expected checkpoints and number of Jira requests before approving a run.
- Open each Jira issue and inspect the status and timing of its request, queue, filter and SLA observations.
- Link required tests to a Jira work item, record a stage and compare results across a change and its repair.
- Reconcile an uncertain create using its run marker and Jira issue details before approving a fresh run.

Synthetic requests are real Jira issues and remain subject to the test desk's notifications, automations and retention settings. Use a designated test project and synthetic data.

## Example: a routing regression

The planned walkthrough uses two request variants. It still needs to be run on a live JSM site.

| Stage | Critical request | Standard control | First-response SLA |
| --- | --- | --- | --- |
| Baseline | In the expected queue | In the expected queue | Started for both |
| Changed desk | Absent in a complete final check | In the expected queue | Started for both |
| Repaired desk | In the expected queue | In the expected queue | Started for both |

Each run creates a fresh request. The six issue keys let a reviewer inspect the observations in Jira and follow the repair.

## Architecture

```mermaid
flowchart LR
    Admin[Service project admin] --> UI[Forge Custom UI project page]
    UI -->|Forge bridge| Resolver[Forge resolver]
    Resolver --> Service[Run and change review service]
    Service --> Rules[Checkpoint and verdict rules]
    Service --> Jira[Jira and JSM adapter]
    Jira -->|Current user permissions| JSM[Jira Service Management Cloud]
    Service --> Store[Forge SQL repository]
    Events[Install event and scheduled maintenance] --> Store
```

The app uses Node.js 22, JavaScript ES modules, Forge Custom UI, Forge SQL and the Jira/JSM Cloud REST APIs. Forge's `asUser()` context applies the caller's Jira permissions. The browser initiates observations while the run is open. An interrupted run retains its original observation window.

The [architecture document](ARCHITECTURE.md) describes component contracts, SQL admission, recovery, load budgets, security and deployment qualification. The [SRS](RelayProof-SRS.md) defines behavior and the acceptance matrix.

## Prerequisites

- Node.js 22, npm and the Forge CLI.
- An Atlassian development site with Jira Service Management Cloud.
- An account authorized to install the app, administer the test service project and act as a JSM agent.
- A designated test service project with a readable request type, queue and SLA.
- A synthetic reference request in that project whose summary contains “test” and whose expected SLA is visible in JSM.

For the paired example, use a request type with a native single-select routing field and two local options, such as Critical and Standard. Configure both to enter the same queue and start the same first-response SLA. RelayProof reads the site's field and option metadata. It blocks a preview when a required field is unsupported.

See [Forge setup](https://developer.atlassian.com/platform/forge/) and [provisioning a development site](https://developer.atlassian.com/platform/forge/provision-a-demo-development-site/).

## Build and install

Run these commands from the repository root:

```sh
npm ci
npm run check
forge login
forge register
forge lint
forge deploy -e development
forge install -e development --site YOUR-SITE.atlassian.net --product Jira
```

Run `forge register` once to associate the checkout with a new Forge app. It updates the placeholder app ID in `manifest.yml`. Use the actual site hostname for `YOUR-SITE.atlassian.net`.

After installation, open **RelayProof** in the JSM project's navigation. The install event queues SQL migrations, and an hourly scheduled function provides a maintenance fallback. If storage is still being prepared, refresh after the installation-triggered migration completes. [Forge schema migrations](https://developer.atlassian.com/platform/forge/storage-reference/sql-api-schema/)

| Command | Purpose |
| --- | --- |
| `npm ci` | Install the locked dependencies. |
| `npm test` | Run the Node.js fixture tests. |
| `npm run build` | Build the Custom UI into `dist/ui`. |
| `npm run check` | Check entry-point syntax, run tests and build the UI. |
| `forge lint` | Check the app and manifest with the Forge CLI. |

## Run the six-request walkthrough

1. In the test project, configure the request type, severity options, queue and SLA described above. Create the synthetic reference request and confirm its SLA in native JSM.
2. Open **Setup**. Inspect request-type compatibility, queue access and the reference SLA. Review the desk's automations and notifications, then enable it.
3. Open **Tests**. Save a Critical test. Duplicate it and change the routing option to Standard. Review both tests' expected queue and SLA.
4. Create or open a test Jira change. In **Change review**, enter its work item key and declare the **Baseline** with both saved tests required. Preview and approve the pair. Confirm both requests reach the queue and both SLA starts are recorded.
5. In native JSM, edit the queue filter to exclude Critical while retaining Standard. Declare the **Changed desk** revision, preview and approve a fresh pair, and wait for the final queue check. Inspect the two Jira issues and their SLA records.
6. Restore the filter in JSM. Declare the **Repaired desk** revision and run the pair again. Open the comparison and inspect all six issue links and timestamps. Jira remains the place for the rollout decision.

Use a small queue that fits on one page to demonstrate a verified absence. To retain option-only historical filter differences, enable the setting on the test desk and use a supported predicate such as `cf[10410] IN ("Critical", "Standard")`. Use your site's field ID and option labels. Other expressions use digest-based drift detection.

## How results are determined

| Result | Meaning |
| --- | --- |
| **Running / pending** | A required observation is still within its window. |
| **Passed** | The relevant request, queue or SLA checkpoint was observed under its documented conditions. |
| **Failed** | Jira supplied sufficient evidence for a negative checkpoint within the final-read conditions. |
| **Inconclusive** | RelayProof could not establish the checkpoint, for example because access, pagination, timing or a dependency response was incomplete. |
| **Uncertain create** | Jira may have created the request but RelayProof did not receive a usable identity. Reconcile before a fresh approval. |

The nominal observation window is 60 seconds, with a final read through 65 seconds. A queue match observed within the window passes. A definitive queue absence requires a complete single-page final read and confirmed issue visibility. A partial queue scan remains inconclusive. An SLA can pass using a qualifying ongoing or completed cycle with a recorded start.

The change review reports **Ready for review**, **Checks failed** or **Evidence incomplete** based on required test evidence. The latest admitted run for each required test revision governs its result. Changed or inaccessible evidence can make the review incomplete. See the [observation contract](RelayProof-SRS.md#3-observation-contract) and [change review rules](RelayProof-SRS.md#8-change-verification-for-the-agentic-sdlc).

## Permissions, data and recovery

The manifest requests `read:jira-work`, `read:servicedesk-request` and `write:servicedesk-request`. The app uses the current user's Jira access for API calls and rechecks access when displaying protected evidence.

Each run has a unique approval and marker. A conditional SQL update admits the request before the Jira create call. If the response is ambiguous, RelayProof searches for the marked issue and verifies its identity. A fresh preview and approval creates a separate run.

Run evidence expires from RelayProof reads after 30 days. Scheduled maintenance purges expired rows in bounded batches. Native Jira issues follow the test desk's own retention process. The architecture document lists a known limitation where a throttled history permission check can currently make history appear empty.

## Repository layout

```text
manifest.yml          Forge modules, scopes and runtime
src/index.js          Resolver, lifecycle and Rovo read handlers
src/service.js        Test, run and change-review orchestration
src/domain.js         Validation, observations and verdict rules
src/jira.js           Jira and JSM API adapter
src/storage.js        Forge SQL schema, queries and maintenance
ui/                   Custom UI, styles and polling
scripts/build.mjs     UI build
test/                 Node.js fixture tests
RelayProof-SRS.md     Product requirements and acceptance matrix
ARCHITECTURE.md       Runtime design and qualification criteria
```

## Testing and judge access

The fixture suite covers field validation, timing, approvals, reconciliation, permission-related behavior and a simulated six-request workflow. Hosted SQL concurrency, live Jira permissions, SLA behavior and installation on another site still need live checks. Record the site, app revision, actor, issue keys and outcomes against the [SRS acceptance matrix](RelayProof-SRS.md#7-release-acceptance-matrix).

For judge access, the registered app owner must deploy the appropriate version, enable Forge sharing and generate an installation link. Verify installation and the walkthrough on a separate site with its own request type, queue, SLA and options. No judge installation link is included in this checkout. [Forge distribution](https://developer.atlassian.com/platform/forge/distribute-your-apps/)

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Storage is preparing | Allow the install migration to complete, then refresh. Check the Forge environment and logs if it persists. |
| Request type cannot be previewed | Inspect required fields and current option values. RelayProof reports unsupported required input shapes. |
| No SLA is available | Select a synthetic reference request in the same desk and confirm the intended SLA appears in JSM. |
| Queue result is inconclusive | Check issue visibility, the queue's result size, timing and Jira access. Use a small test queue for the complete final absence check. |
| Jira asks the app to wait | Honor the displayed retry timing. If throttling crosses the observation deadline, unresolved checkpoints become inconclusive. |
| Create result is uncertain | Use **Reconcile in Jira** and inspect the issue before approving any new run. |
| A user cannot see evidence | Verify current service-project, queue, change and issue permissions and Forge consent for that user. |

For the full recovery and load qualification plan, see [ARCHITECTURE.md](ARCHITECTURE.md).
