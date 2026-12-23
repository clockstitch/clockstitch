# Contributing

Use [Node 24 and the development setup](README.md#development). Keep patches focused. Preserve local storage, offline tracking, explicit overlap decisions and per-action approval unless the user has enabled routine changes for that connection.

1. Reproduce bugs and recurring review findings with synthetic data. Follow the regression steps below.
2. Run `npm run lint`, `npm run format:check` and `npm run test:all`. Use `npm run format` to apply formatting. See [test requirements](TESTING.md).
3. Check visible changes at narrow and full size, in both themes, with keyboard navigation. Review differences before updating visual references.
4. Describe what changed and which platforms were actually exercised. Exclude local profiles, private keys, signed artifacts, personal paths and real client data.

Use [private reporting](SECURITY.md) for security findings. See [RELEASING.md](RELEASING.md) for maintainer steps.

## Reviewing What’s new

**Authors** choose one option in the [PR template](.github/pull_request_template.md). The release workflow reads the files on the selected main commit. Checking a box or editing the PR description alone won’t queue a highlight.

- **Queued automatically.** For a feature people should discover or configure, add one object to [highlights.json](src/ui/highlights.json). Give it a unique, permanent lowercase ID, title and description. Omit the version. Add a matching bullet under [Unreleased](CHANGELOG.md#unreleased) with the PR number once known, for example `(#123)`. Link both in the PR.
- **Updated existing highlight.** Keep its ID when correcting wording or retiring a shortcut. Set `archive` to `true` to move an older item out of the regular overview. Keep published entries so their history remains available.
- **No highlight needed.** Give a short reason, such as “Only test fixtures changed.”

For example, the following entry would add a shortcut to the existing backup settings.

```json
{
  "id": "backup-folder-selection",
  "title": "Choose a backup folder",
  "description": "Keep another copy of new backups in a folder you choose.",
  "action": "copies"
}
```

Use `"featured": true` on up to two highlights per release. They appear as banners in catalog order. Without featured entries the release uses ordinary rows. Only a major release starts a new What’s new page. Minor and patch releases add to the page for their major version, so 0.x releases stay together until 1.0.0. Banners come from the newest release that has featured entries. Version history and unread tracking stay independent of the overview.

The optional `action` accepts `projects`, `copies` or `assistants`. Omit it for informational entries. The optional `icon` defaults to `Sparkles`. Leave [highlight-history.json](src/ui/highlight-history.json) to the [release workflow](RELEASING.md#release-notes).

**Reviewers** compare the decision with the diff. Verify the ID is new for a new feature and unchanged for an edit. Check any affected shortcut from **What’s new**, including when a feature is renamed or removed. Confirm **Release history** stays read-only. Use `npm start` to preview pending entries under **Unreleased**. The PR quality job runs `npm run test:upgrades` with all stable tags to check the catalog against published history before merging.

## Dependencies

Add a package to `dependencies` if code in `src/` imports it at run time, even though the build bundles it. Everything else goes in `devDependencies`. The build fails if it would ship a development-only package.

## Prevent repeat failures

For a significant bug or recurring review correction, include the following evidence in the PR.

1. Describe the smallest reproduction, expected behavior and observed failure. Keep a failing example or a link to the affected CI step.
2. Add a regression test that fails for that reason on the original code. For a timing issue, control the order of events or inject the failing operation.
3. Fix the cause and rerun the failing case and the relevant suites. Preserve assertions, time limits and approval boundaries.
4. Check for other entry points. Decide whether a shared abstraction or automated check can prevent the same mistake. Record the decision and any follow-up.
5. When a release is affected, name the platform and behavior to recheck. After a maintainer approves and publishes the release, repeat the check with sample data and record the version and result in the issue or PR. A passing PR alone does not establish a released fix.

Product decisions and release approval stay with people. Use private reporting for sensitive reproductions and logs.

## Claude Code plugin

People install [the plugin](plugins/clockstitch/README.md) from the default branch, so merging a change publishes it before the next app release. Keep it working with the current release. Never add a connection profile. After editing [the skill](skills/clockstitch/SKILL.md), copy it to `plugins/clockstitch/skills/clockstitch/SKILL.md`. A test compares them.

## Desktop tests

Create the profile with `tempHome()` from `tests/desktop-fixture.mjs`. Use `openDesktop` or `launchElectron` with that profile, or `runElectron` for a fixture that exits before Playwright can attach. Only the existing installer lifecycle suites can opt into a disposable account’s default profile. Capture the error and available windows with `await captureFailure(name, app, error)` in the catch block, rethrow the original error and clean up in `finally`.

Wait for a specific event or state. Keep polling bounded. Use the test runner’s `skip` or `todo` option with a written reason when a case genuinely cannot run. Focused tests and inline ESLint overrides fail lint. Explain any coverage exclusion with `-- reason`.

## Commit attribution

Keep human authors and co-authors on commits. The default branch rejects Claude and Dependabot author emails and co-author lines. The project settings turn off Claude Code’s automatic commit credit. Check the commit messages before opening a PR, including any messages copied from another branch.

Dependabot still proposes updates. Review the diff and release notes, then apply the update on a fresh branch from main with `git merge --squash <reviewed-commit>`. Inspect the staged diff, commit with a fresh message referencing the original PR, and open a maintainer PR. Close the Dependabot PR once the replacement merges.
