# Clockstitch test guide

Run `npm run test:all` after the [development setup](README.md#development). The tests use synthetic projects, temporary application profiles and real SQLite files. No bot account, server or personal database is needed. The crash check deliberately stops a dedicated test process.

On a Mac, local tests of a development build run in the background by default. Electron still needs a graphical session. Its test windows are transparent, ignore mouse input and cannot take keyboard focus. Playwright can still use keyboard shortcuts, capture screenshots and check the native show and hide events. The test app can appear in the menu bar.

To watch a run for debugging, use `CLOCKSTITCH_TEST_HEADED=1 npm run desktop:test`. The same setting works with `npm run test:all`, `npm run test:coverage:app` and individual test scripts. CI, tests of packaged executables and Windows runs keep their usual window behavior.

[Verify one feature](#verify-one-feature) · [Local checks](#what-the-checks-cover) · [Performance limits](#measuring-responsiveness) · [Release test results](#release-test-results) · [Visual changes](#visual-changes) · [Direct upgrades](#direct-upgrades) · [CI and native installation](#ci-and-native-installation)

## Verify one feature

After the development setup, run one command from the repository root. Each command builds the app, runs the relevant Node suites and exercises the real desktop UI with an isolated profile. A graphical session is required.

| Command | Desktop checks |
| --- | --- |
| `npm run verify -- timers` | Choose how to handle overlapping timers, run both and stop both. |
| `npm run verify -- backups` | Create a manual backup, change projects, restore the saved state and undo with the safety copy. |
| `npm run verify -- assistants` | Confirm a change in assistant permissions and revoke access. No live account is used. |
| `npm run verify -- updates` | Reject an expired offer and accept a fresh one in a temporary app copy. Both are signed locally with a test key and use inert installer bytes. |

Open the printed `index.html` path under `.cache/verify/`. Each run gets a new directory with a JSON report, step timings, test counts, logs and screenshots. Failures return a nonzero status. A failed build blocks the UI check so it cannot exercise stale output. If a test fails, the UI check still runs after a successful build. A desktop failure saves the error and captures available windows before cleanup. Check logs and images for local paths before sharing.

These commands complement `npm run test:all` and the native installer checks in CI. They do not install an update, access a personal profile or verify public downloads.

## What the checks cover

| Command | Checks |
| --- | --- |
| `npm run check` | TypeScript and the unit test suite. These exercise timer updates, overlap decisions, reports, time zones, persistence, permission checks, retention, restore, rollback, recovery, CSV merges, project approvals, update signatures, checksums and oversized or invalid downloads. |
| `npm run test:upgrades` | Checks direct upgrades from each supported Clockstitch release. [Fetch the release tags first](#direct-upgrades). |
| `npm run test:coverage:app` | Instruments every executable TypeScript and TSX module in `src/` and combines unit tests, desktop flows, fault scenarios and the accessibility audit. Requires the Electron runtime and a graphical session. |
| `npm run desktop:test` | Builds the app and drives it with Playwright. Includes timer and tray interactions, control layout, editing, a real local MCP stdio client, restarts, undo after restore and a real 30-second backup cycle. Checks onboarding, navigating historical weeks, decimal hours, minute entry, switching to exact times, lengthening and shortening a manual session with exact report totals, saving notes while stopping a timer, and project creation, multiple assistant permissions, adding time, undo, revocation and CSV transfers via MCP and the helper, including live UI updates. Native file dialogs and an invalid update response are simulated. |
| `npm run test:crash` | Terminates the Electron test process after a committed change. Reopens the same profile and checks the running timer, new project and manual backup. |
| `npm run test:visual` | Compares eight fixture screenshots of the built renderer. Includes the overlap decision, mini timer, timeline, reports, backups, restore and narrow dark mode. |
| `npm run test:performance` | Creates 100,000 sessions over 2,000 days, exercises timer writes during backup, reads and edits old entries, and checks a historical weekly report against SQLite. |

Run `npm run build` before running the visual, crash or performance checks individually. To test a packaged app, pass its executable path to `node tests/desktop.mjs`, `node tests/desktop-crash.mjs` or `node --import tsx tests/performance.mjs`.

[Billing desktop tests](tests/billing-desktop.mjs) are part of `npm run desktop:test`, `npm run test:all` and application coverage. After a build, run `node tests/billing-desktop.mjs` for just these flows. A disposable profile exercises duration corrections, rounding previews, budget warnings in both windows, monthly estimates, weekly and monthly bars and lines, separate graph preferences, chart switches and expandable rows in a single list, navigation to projects in other months, tracked and billable comparisons, keyboard navigation from Week to Day, project shares, budget progress, currency selection, table sorting, review decisions, CSV reconciliation and hidden financial amounts. The test checks that chart previews leave the report on the selected period and **Top 5** restores the ranked selection. It resizes the report and project editor to check navigation alignment, graph visibility, expanded budgets and long names at high zoom. It captures screenshots in `.cache/billing/` and checks layout and accessibility. On macOS the default background run also checks that both windows are transparent and cannot take focus. Electron still needs a graphical session.

[Billed period tests](tests/billing-periods.mjs) mark work as billed, change it, compare the difference and unmark it, and check billing time zones, archived projects and lasting budget alerts.

[Report option tests](tests/report-options.mjs) cover custom dates, the project filter, notes in the CSV and matching totals.

[Timer correction tests](tests/timer-corrections.mjs) cover editing and discarding running timers, time away, idle time, undo, unsaved changes, lasting messages and the mini timer shortcut. System dialogs, idle time and the global shortcut are simulated.

[Unsaved change tests](tests/unsaved-desktop.mjs) type times and dates key by key and check note drafts, notes saved with a stop and questions about unsaved changes.

[Search and shortcut tests](tests/finding-desktop.mjs) cover search, notes on running timers, **Start again**, end times, the clock setting, project filters, deleting projects, menus and the shortcuts dialog. They check accessibility and overflow in both themes at three window sizes.

[Time-only desktop tests](tests/tracking-only.mjs) run in the same suites. Both desktop suites run in the Mac and Windows visual jobs on pull requests. After a build, use `node tests/tracking-only.mjs` to check tracked overage review, chart visibility preferences, daily entries including overnight work, keyboard navigation, accessibility and narrow layouts. The test enables billing, archives and restores the project, then switches billing off and checks historical entries and CSV exports for all three report periods. Screenshots go to `.cache/tracking-only/`.

[Reminder desktop tests](tests/reminders-desktop.mjs) also run in both suites and both visual jobs. After a build, use `node tests/reminders-desktop.mjs`. The test turns reminders on, checks for one notification per limit across a restart, copies the Claude Code hook and plugin command from Integrations and runs both hooks through the platform shell. On Windows the plugin runs in PowerShell and Git Bash. It checks the wake message and exit code, that the hook exits at once in a script, the reminder in a tool reply and a revoked connection. Native notification delivery is replaced, and Claude Code itself doesn’t run. Check a changed hook or plugin in a real session before merging it. Use `claude plugin validate plugins/clockstitch` after editing the plugin. Screenshots go to `.cache/reminders/`.

Coverage gates require 95% lines, 85% branches and 95% functions across the core modules loaded by the Node tests. Coverage is source-mapped. The Node suite covers the standalone TypeScript modules under `src/`. It runs `backup-worker.ts` in a worker thread against a temporary SQLite database and launches `connector.ts` as both a desktop helper and an MCP server. The connector tests use a temporary local socket or Windows named pipe. The integration test launches six desktop helper processes and one MCP server, pairing independent commands within its 20-second limit. On failure it reports the active phase before cleanup. The Node percentages exclude the Electron entry point compiled by the platform fixture, the isolated preload and the renderer. Use the application report for those modules.

The [timer model test](tests/timer-model.test.ts) checks 13 commands against all eight combinations of running and stopped timers across three projects. Each case starts with completed entries and a gap. An independent minute-by-minute model checks entry counts, time per project and elapsed time, counting overlapping minutes only once for elapsed time. Run it alone with `node --import tsx --test tests/timer-model.test.ts`.

For a per-file report, run `npm run test:coverage:app` and open [the HTML report](.cache/coverage/index.html). JSON, JSON summary and LCOV files are in the same directory. This command uses Istanbul on the original source in a temporary copy. It counts executable statements and branch alternatives. The Node gate uses V8 source maps, which can attribute a miss to a type, comment or declaration. Compare percentages within the same report format.

The application report includes child processes, the backup worker, Electron main, the isolated preload and both renderer windows. Type declaration files (`.d.ts`) have no executable code. The report starts every runtime source file at zero and fails if a module records no executed statements. Production builds contain no recorder. Coverage reflects the host OS and the scenarios exercised. Run the regular visual, crash and performance checks with `npm run test:all` to verify the uninstrumented build.

[Desktop edge tests](tests/desktop-edges.mjs) use temporary profiles, real SQLite backups and controlled native dialogs. They cover canceled recovery, newer database versions, timer recovery, overlapping requests, skipped local times and unavailable services. Login, installation and power events are simulated. Update tests cover automatic downloads, cache reuse, failed verification and explicit restarts.

[Main process tests](tests/main.test.mjs) run the application entry point with controlled macOS and Windows callbacks, a temporary SQLite profile and a simulated scheduler. They cover startup, shortcut handling, revoked requests, backup errors, and shutdown while a worker is busy. [Renderer tests](tests/renderer-cases.mjs) run in Electron with the real preload and hold replies to verify state ordering, duplicate submissions, stale history, and cleanup on unmount. They also verify report retries, week changes and cache invalidation. The tests check the Chromium accessibility tree for offscreen project controls and entry notes before scrolling. These simulations do not verify native installation or operating system behavior on another platform.

The [desktop audit](tests/desktop-audit.mjs) runs axe on the main views and mini timer. It selects WCAG 2.0 and 2.1 A and AA rules, WCAG 2.2 AA rules and best practices. It checks keyboard focus during note entry, backup navigation and deletion recovery, date and month field sizing, parallel timer and calendar labels, and project colors and switches under forced colors. In the mini timer, the audit checks that cancelling Stop all returns focus to the button and confirming it moves focus to the visible timer status. The deletion check uses 12 entries and advances the renderer clock by 15 seconds before restoring an entry with the keyboard. It also checks that consecutive deletes update the live region and Undo restores only the latest entry.

When the desktop audit, recovery scenarios, visual comparisons or delayed renderer tests fail, look in `.cache/test-failures/` for the error log and available window screenshots. The audit also saves the first view with axe violations before continuing to the remaining views. Visual jobs keep these files for five days in `desktop-test-failures` on Mac and `desktop-test-failures-windows` on Windows. See [desktop test requirements](CONTRIBUTING.md#desktop-tests) for new suites.

The audit uses a temporary copy of the application with an ephemeral Ed25519 public key, mock responses and intercepted OS callbacks. It pauses a download to verify that Settings shows progress and timers remain interactive. It checks the restart banner, keyboard activation, duplicate requests, failed installation, expiry and sender rejection without launching an installer, changing login settings or connecting to a real bot. The visual test also checks timeline label separation at 404, 680, 900 and 1,024 pixels. Review keyboard and screen reader behavior on the target OS separately.

After a Mac build, run `node tests/mac-one-click.mjs` to exercise the real replacement helper. This opens real app windows. The test packages disposable builds with a temporary signing key and local download responses. It checks that a new version that fails to start is replaced by the previous one. A simulated relaunch failure checks cleanup of the download and staged app and verifies that backups still work. The next launch verifies that the replacement opens automatically with the same running timer even when a window blocks a normal quit. The Windows lifecycle suite checks that the silent update switch launches the installed executable and preserves shortcuts and data.

Use `npm run lint`, `npm run format:check` and `npm run audit:advisories` before opening a PR. The visual jobs run the unit suite on Mac and Windows for each PR. The quality job runs it in UTC, Santiago, Havana, the Azores and Lord Howe Island. The calendar test also covers Chicago and verifies calendar boundaries across gaps and repeated hours.

[Forced shutdown tests](tests/reliability.test.ts) also interrupt dedicated child processes immediately after a timer commit, after writing an unfinished snapshot and inside an uncommitted restore. They check that committed data survives, the incomplete restore rolls back, unrelated files are untouched and the last verified copy is readable. These are process crashes. Physical media failure and power loss have different failure modes.

## Measuring responsiveness

The timer screen loads entries from the start of the previous calendar week (Monday) plus every open timer. A Sunday or Monday report uses the same week boundary in the calendar, database history and local connector. SQLite loads older weeks on demand. Timer actions, edits, deletions, changes to existing projects and preferences send only the committed changes to both windows. Each window fetches a fresh snapshot if it misses an update. The main window can reuse up to three historical weeks at the same revision. A separate worker handles backup creation, validation and restore. During restore, Clockstitch temporarily blocks competing edits. It continues to commit timer changes with full SQLite synchronization.

Run `npm run build` followed by `npm run test:performance` to measure a local build with 100,000 entries. The test measures 24 start and stop clicks, then repeats the series while requesting a manual backup. Timing starts at the renderer click and ends when React updates the button after the database commit. It excludes physical input and display latency.

| Measurement | Required result |
| --- | --- |
| Session rows loaded at startup | Fewer than 1,000 |
| 95th percentile timer update | Under 100 ms |
| Slowest timer update | Under 250 ms |
| Load a day from older history | Under 500 ms |

The older-day measurement starts at the date input event and ends when the requested entry is visible in the renderer. It includes the history request, SQLite read and React update. The log also reports the elapsed time including Playwright, whose visibility checks can be spaced 500 ms apart. The older day is measured once.

Both timer limits apply with and without a backup. If a series exceeds either limit, the test logs the result and repeats the series up to twice. It reports startup time separately. Compare runs on the same hardware under similar load.

### Comparing revisions

Run the same two scripts in each checkout with the same Node and Electron versions. If the older checkout predates the benchmarks, copy just these scripts into its tests directory. Alternate which build runs first and compare the median across several runs on the same machine. Both benchmarks use temporary profiles. Timings vary by hardware and load, so the regular performance limits above still apply.

| Command | Scope |
| --- | --- |
| `node --import tsx tests/benchmark-history.mjs` | Uses 100,000 sessions on ten projects. Measures editable time boundaries, SQLite interval and day reads, a note update, two-row CSV previews with adjacent or widely separated dates, assistant activity and a start/stop pair. The standard run also creates and validates a manual backup, exports a CSV file and previews the full export. Add `--million` to exercise one million sessions without the full-file operations. |
| `node --import tsx tests/benchmark-history.mjs --budget` | Measures a day report and budget usage with one lifetime budget among 1,000 projects. Checks both totals, counts entries read for the report and times fresh reads separately from a warm worker request on the unchanged database. Use `--million` for a million sessions. |
| `node --import tsx tests/benchmark-desktop.mjs` | Run `npm run build` first. Measures 24 clicks in each window and seven trips through entries, the editor, Timeline, Reports, Projects and Settings. The default profile has 160 projects and 180 entries per day. Set `CLOCKSTITCH_BENCH_PROJECTS` to `10` or `1000` to try 50 or 450 daily entries, respectively. All three profiles have 100,000 sessions. |

To compare memory use, add `--peak-backup`, `--peak-export` or `--peak-restore` to the history command, optionally with `--million`. These modes report elapsed milliseconds without a warm-up and process peak resident memory in MiB, including setup. The restore mode times preview and restore separately. Its peak includes creating the source backup and restoring into an empty destination. Run each comparison in a fresh process. The million-session CSV exceeds the import size limit, so the export test skips reimport.

The standard history run times the local operations after a warm-up. Its CSV measurement includes reading the file and preparing the preview. It excludes the picker, approval and import commit. The desktop script times a click through the matching DOM change, including any IPC and SQLite work on that path. It excludes physical input and screen refresh. Check each result separately. A large change in an old interval lookup may have little effect on a timer click.

## Release test results

All four installed builds passed the desktop, crash recovery and performance checks in the [Clockstitch 0.7.0 release run](https://github.com/clockstitch/clockstitch/actions/runs/49340022742). The [quality job](https://github.com/clockstitch/clockstitch/actions/runs/49340022742/job/151832513770) passed 103 unit tests. The [installer job](https://github.com/clockstitch/clockstitch/actions/runs/49340022742/job/151833296682) matched 76 Windows app files per architecture, verified four test signatures and checked both installer hashes.

Each row links to the job that measured 100,000 synthetic entries. Times are in milliseconds. Launch ends when the first Start button appears. The timer columns show the 95th percentile (p95) for 24 clicks per series.

| Installed build | Launch | Timer p95 | Timer p95 with backup requested | Open older day |
| --- | ---: | ---: | ---: | ---: |
| [Windows x64](https://github.com/clockstitch/clockstitch/actions/runs/49340022742/job/151840361584) | 679 | 12.3 | 22.9 | 38 |
| [Windows ARM64](https://github.com/clockstitch/clockstitch/actions/runs/49340022742/job/151840361744) | 484 | 39.8 | 23.6 | 31 |
| [Mac · Apple silicon](https://github.com/clockstitch/clockstitch/actions/runs/49340022742/job/151840361500) | 1,087 | 9.5 | 17.5 | 42 |
| [Mac · Intel](https://github.com/clockstitch/clockstitch/actions/runs/49340022742/job/151840361533) | 1,555 | 20.5 | 9.3 | 101 |

All four platforms passed both timer checks on the first series. Hardware and background activity affect results.

<details>
<summary>Clockstitch 0.6.0 results and Windows x64 retry</summary>

All four installed builds passed the desktop, crash recovery and performance checks in the [Clockstitch 0.6.0 release run](https://github.com/clockstitch/clockstitch/actions/runs/49326195197). The [quality job](https://github.com/clockstitch/clockstitch/actions/runs/49326195197/job/151782677053) passed 87 unit tests. The [installer job](https://github.com/clockstitch/clockstitch/actions/runs/49326195197/job/151783500902) matched 76 Windows app files per architecture, verified four test signatures and checked both installer hashes.

The same timing definitions apply. All times are in milliseconds.

| Installed build | Launch | Timer p95 | Timer p95 with backup requested | Open older day |
| --- | ---: | ---: | ---: | ---: |
| [Windows x64](https://github.com/clockstitch/clockstitch/actions/runs/49326195197/job/151792845670) | 607 | 108.1 → 8.4 | 24.2 | 39 |
| [Windows ARM64](https://github.com/clockstitch/clockstitch/actions/runs/49326195197/job/151792845781) | 632 | 11.9 | 14.4 | 53 |
| [Mac · Apple silicon](https://github.com/clockstitch/clockstitch/actions/runs/49326195197/job/151792845669) | 652 | 12.5 | 6.8 | 42 |
| [Mac · Intel](https://github.com/clockstitch/clockstitch/actions/runs/49326195197/job/151792845755) | 2,557 | 22.5 | 55.2 | 126 |

Windows x64 exceeded the 100 ms limit on the first series and passed on the second. The other three builds passed on the first series.

</details>

## Visual changes

The visual test uses fixed local dates, example projects, real app styles and a test IPC fixture. It renders the production UI in Electron at a fixed scale. It ignores small color and edge differences, then fails if over 0.2% of a view changes. Inspect `.cache/visual` for captures and highlighted differences. Review deliberate changes against [the checked-in images](tests/baselines) before regenerating locally on macOS with `node tests/visual.mjs --update`. CI cannot update these images.

Windows uses [eight Windows references](tests/baselines/windows) automatically because text, colors and scrollbars render differently from macOS. To refresh these references, review the captures and differences on Windows before running `node tests/visual.mjs --update` on Windows. The test selects one set before capture and never falls back to another on failure. The `visual-windows` job runs these comparisons on Windows x64. Successful runs keep the original fixture screenshots in `visual-windows-captures` and `visual-captures` for one day so reviewers can check small branding changes even when the full image stays within tolerance. Inspect `visual-windows-failures` for captures and highlighted differences if a comparison fails.

GitHub's macOS 15 runner renders some text and icon edges differently from the local Mac. The Mac visual job uses `--macos-15-runner` to select [its own eight references](tests/baselines/macos-15-runner). The [macOS](https://github.com/clockstitch/clockstitch/actions/runs/49687604118/job/153053742275) and [Windows](https://github.com/clockstitch/clockstitch/actions/runs/49687604118/job/153053742324) jobs for [PR #45](https://github.com/clockstitch/clockstitch/pull/45) supplied the reviewed images for Timers, the narrow dark layout, the overlap prompt, Timeline, Reports and the mini timer. The backup and restore references remain from [the earlier run](https://github.com/clockstitch/clockstitch/actions/runs/49216102984). All three sets use identical viewport sizes, fixtures and pixel limits. Review each affected capture and highlighted difference from the `visual-failures` artifact before committing any intentional reference changes. Only copy the reviewed original screenshots, excluding the `-diff.png` overlays.

## Desktop assistant setup

`tests/desktop.mjs` intercepts clipboard writes in the temporary test profile. It verifies that opening and canceling setup leaves access off, that an unnamed helper cannot read data and that disconnecting the last assistant stops the local service. It selects Grok Bot and runs the exact setup command through PowerShell on Windows or the shell on macOS. It verifies the read-only response, skill text, second suggested name, time entry, undo and revocation. It separately exercises a named MCP server. `tests/assistant-setup.test.ts` checks quoting, account paths, credential separation and each installation command.

For a live Windows acceptance check, use the [illustrated walkthrough](docs/grok-bot-windows.md) with sample data and a private bot. Verify Allow once, approve a first entry, then test routine access, undo and disconnection. Confirm the saved skill in Grok Bot and check for credentials or personal paths before reusing it. Automated local tests cannot verify the bot's interpretation, policy, approval UI or skill storage.

## Direct upgrades

Fetch all release tags with `git fetch origin --tags`, then run `npm run test:upgrades` from a trusted checkout with Node 24, Git and tar. This runs the database and backup writers from each stable Clockstitch tag starting at 0.5.0, using synthetic profiles under `.cache`. It checks the profile location, a direct upgrade to the candidate, a second launch, old and new backups, restore, running timers, Unicode notes, preferences, database integrity and shared signing trust. Both historical platform updaters must accept the publisher's manifest with a temporary key and simulated installer bytes. Use the unprivileged quality job for this test. Never run historical code with a signing key.

Add new schema changes at the end of `src/migrations.ts`. Keep each step synchronous and inside the runner's transaction. Preserve earlier steps and teach the backup reader how to handle any new portable format. Add regression tests for the old and new shapes. The unit suite also exercises denied backup writes, failed validation, interruption between steps, rollback, restart and rejection of newer schemas.

## Security checks

After `npm ci --ignore-scripts --include=dev`, run `npm run audit:signatures` to check registry signatures and available provenance attestations. It tries once more if the registry fails. CI checks each runner's installation before using the packages. Keep development dependencies in scope because they build and package the app.

Run `npm run audit:advisories` to check for high and critical advisories, including development dependencies. If an advisory cannot be fixed yet, add it to [advisory-exceptions.json](scripts/advisory-exceptions.json) with the package, the reason it does not affect Clockstitch and an expiry date. The check fails again once the exception expires.

The visual jobs request JSON so an attestation failure includes npm’s reason. Check the error code, package, version and integrity against the lockfile and a fresh install on the same Node and npm versions. Missing signatures or invalid attestations still fail the job. Keep the original failure log when comparing results.

On Linux x64 or Apple silicon, run the [pinned scanners](scripts/security-scan.sh) from the repository root. The script checks each download against its SHA-256 digest before running it. When updating a scanner, review its release and refresh both platform hashes.

- `bash scripts/security-scan.sh zizmor` checks workflows and Dependabot configuration offline after download. Medium and high findings in the auditor profile fail the desktop quality job.
- `bash scripts/security-scan.sh osv` checks `package-lock.json` and `scripts/installers/requirements.txt` against OSV. The [OSV workflow](.github/workflows/osv.yml) runs nightly at 08:37 UTC, on demand and on PRs changing those files, the scanner or its workflow. Review the job log for affected versions and rerun after updating the dependency.

Dependabot security updates are enabled in repository settings. The seven-day cooldown in [dependabot.yml](.github/dependabot.yml) applies to routine version updates except Electron, whose minor releases can carry Chromium security fixes without an advisory. Follow the [maintainer review process](CONTRIBUTING.md#commit-attribution) for both kinds of PR.

## CI and native installation

[Clockstitch desktop](.github/workflows/desktop.yml) runs quality checks, direct upgrade tests and unit tests across time zones on pull requests, pushes to `main` and manual runs. A new push cancels an older run on the same PR or on `main`. Manual runs are separate.

To save runner time, [scripts/ci-scope.mjs](scripts/ci-scope.mjs) chooses the heavier tiers from the changed files. Windows and Mac screenshot comparisons run unless a change only touches docs, the website or root Markdown files, and are skipped on draft PRs. Without installer jobs, the Mac visual job also runs the desktop and crash recovery suites against the build.

The Mac visual job also runs the desktop audit. The [visual comparisons](tests/visual.mjs) use renderer fixtures. Native installer jobs can capture failures in the installed app with a temporary test profile. During the automatic backup wait, the desktop test temporarily disables input to its own window on local interactive runs. Background runs already ignore desktop input. CI keeps the window enabled.

Manual runs build both installers on macOS and test them on the four native runners below. A PR does so when it has the `full-ci` label or changes packaging, updater or installer code, `package.json`, the lockfile or the desktop or publish workflow. Add the label before merging any change that could affect the installed app, and remove it to return to the quick checks. On `main`, this work runs when the package version is newer than every stable `vX.Y.Z` tag, including when there are no stable tags. An unreadable tag list fails the check. PRs and manual desktop runs keep installers for one day. Release builds on `main` and runs of **Publish Clockstitch** attest both installers and retain them for seven days. The publisher always runs its own full checks on the proposed version before [release approval](RELEASING.md#publish-a-tested-update).

- Apple silicon and Intel Mac jobs check the disk image, copy the app to a temporary Applications folder, verify the signatures and architectures and exercise it. CI tests same-version replacement on a clean hosted account with the default profile path, SQLite filename and bundle identifier. Pass two different app bundles to `node tests/mac-upgrade.mjs` for an upgrade across releases.
- Windows x64 and ARM64 jobs use the real silent installer and test the installed executable. They check the target and AppUserModelID of both shortcuts before launching the app, the uninstall registry entry, repair, removal, reinstall and retention of data and backups. They also run the desktop, crash and performance suites. The lifecycle test holds a read handle that allows writes but denies deletion of `Clockstitch.exe`. A persistent lock must return Windows sharing violation 32 and leave the app usable. Releasing a temporary lock during one silent uninstall must allow removal. Both cases check the database and backup hashes. The Windows test requires a disposable OS account and refuses an existing installation or profile. The default tests replace the current build. Set `CLOCKSTITCH_PREVIOUS_SETUP` to a trusted earlier Clockstitch installer to test a cross-version upgrade.

For new measurements, open the native jobs in [GitHub Actions](https://github.com/clockstitch/clockstitch/actions/workflows/desktop.yml). Check the job conclusions and read the performance logs for any repeated series. A successful run with skipped installer jobs covers quality and visual checks only.
