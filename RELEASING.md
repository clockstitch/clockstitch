# Building and releasing Clockstitch

Node 24 and npm are used for development. From this directory run the following commands.

```sh
npm ci --ignore-scripts
npm run runtime
npm run test:all
npm start
```

`npm run runtime` verifies the Electron runtime against the pinned package's SHA-256 manifest. `npm run package` creates the host build. On macOS with Xcode command line tools, `npm run package:all` builds all four packages. To run the desktop test against an extracted build, pass the full path to the application executable as the first argument to `node tests/desktop.mjs`. The test uses a temporary data directory and never sends messages to external assistants.

## Build the installers on macOS

Only the build machine needs the packaging tools. Use Xcode command line tools, Python 3, NSIS 3.13 (`makensis`), OpenSSL 3 or 4 and `osslsigncode`. Installer inspection uses `7zz`. The scripts also recognize the local tools already in this workspace's ignored `.cache/tools` directory.

```sh
python3 -m pip install --require-hashes --target .cache/tools/pylib -r scripts/installers/requirements.txt
npm run installers
```

This creates the ZIPs and both installers under `release/`. Use `npm run installers:ci` to build only the Windows Setup and universal Mac disk image without portable ZIPs. To reuse an existing build, run `npm run installers:windows` with the two Windows packages present or `npm run installers:mac` with the built app assets. The latter assembles a universal binary before signing.

For local builds, the Windows script creates a one-time test key and discards it when the build finishes. The public certificate stays in the build verification directory. For a publisher build, set `CLOCKSTITCH_WINDOWS_SIGNER` to an absolute path to a trusted signing program that signs its single file argument in place. Set `CLOCKSTITCH_MAC_IDENTITY` to the appropriate Developer ID Application identity in the Mac keychain, and optionally set `CLOCKSTITCH_MAC_NOTARY_PROFILE` to a `notarytool` keychain profile to submit, staple and validate the disk image with Apple. Without `CLOCKSTITCH_MAC_NOTARY_PROFILE`, no files are submitted to Apple. See [Electron's signing guide](https://www.electronjs.org/docs/latest/tutorial/code-signing).

Run `node tests/windows-package.mjs` (or pass an explicit verification directory path) after the Windows build. To test a Mac replacement, run `node tests/mac-upgrade.mjs <previous.app> <new.app>` with paths to two app bundles. Both tests use temporary directories. Use the latest published app as the previous bundle and the candidate as the new one. Testing two copies of the same build only verifies reinstallation. CI also [tests direct database upgrades](TESTING.md#direct-upgrades) from every supported stable release.

Check the [workflow runs](https://github.com/clockstitch/clockstitch/actions/workflows/desktop.yml) for results on Windows x64 and ARM64, Apple silicon and Intel Macs. CI exercises a local MCP client. Live assistant access needs separate verification. See the [test guide and measurements](TESTING.md).

## Publish a tested update

### Approve a release on GitHub

1. Open [Actions → Publish Clockstitch](https://github.com/clockstitch/clockstitch/actions/workflows/publish.yml) and click **Run workflow**. Keep **main**, select **Publish** and choose **patch**, **minor** or **major**. Start the run whenever the changes you want are on main.
2. Review the proposed version, release notes and [What’s new preview](#release-notes) in the run summary. GitHub builds both installers from the selected main commit with the proposed version and runs the full desktop checks, including Windows x64 and ARM64 and both Mac architectures.
3. Once the installers and their provenance pass verification, review the final notes, source and workflow. Choose **Review deployments → release → Approve and deploy**. Check the five files on the resulting GitHub release.

**Verify only** is the default. It builds and tests the same candidate and previews the notes without requesting approval, using the signing key, pushing a tag or publishing. To publish later, start a fresh **Publish** run. A merge by itself never creates a release.

The workflow calculates the next version from the highest stable `vX.Y.Z` tag. For example, from `v0.5.0`, patch gives `0.5.1`, minor gives `0.6.0` and major gives `1.0.0`. Every job checks the same Git tree. After approval the publisher rechecks main, the last tag, installer hashes and attestations. It pushes a new tag pointing to a child of the tested main commit. Only that child carries the updated package versions, accumulated changelog and in-app highlight history. The workflow never pushes to main or opens a version PR.

Regular pushes to main with an already tagged or superseded version run only quality and visual checks. A manual **Clockstitch desktop** run exercises both installers without publishing.

If main or the previous release changes, start a new run to publish. Installer artifacts are available for seven days. After a publishing failure, inspect tags, drafts and uploads before retrying. If a tag was created, verify its tree and recover the matching draft and assets before starting another release. Never move or reuse a release tag.

### Release notes

#### What’s new in the app

[Feature PRs](CONTRIBUTING.md#reviewing-whats-new) add unversioned entries to [highlights.json](src/ui/highlights.json). Both **Verify only** and **Publish** run [stage-release.mjs](scripts/stage-release.mjs) to compare those IDs with [highlight-history.json](src/ui/highlight-history.json) from the latest stable tag. For tags predating this file, the checked-in history supplies the baseline. When the previous tag is v0.10.0, the planner retains its two published IDs and fills in the missing v0.10.0 features from that baseline. Subsequent tags carry the corrected ledger.

The workflow groups every new ID under the computed version in catalog order. The summary previews the new entries and setup actions. The same version assignments ship offline in the tested app. Existing IDs keep their original release even when the copy or setup shortcut changes. The What’s new overview starts a new page only for a major version. Minor and patch releases add their highlights to the page for the current major version, so 0.x releases stay together until 1.0.0. With no new IDs, the workflow preserves the history and the unread marker.

Compare the changelog with the catalog, including separate features from the same PR. Before approval, check the preview for missing features, duplicates and outdated actions. Correct any problems in the catalog on main and start a new run. A preview or failed run never consumes pending IDs. There is no manual version assignment or cleanup after publishing.

#### GitHub release notes

No PR title convention or label is required. For a user-facing highlight, add one bullet under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md). Use a heading such as `### Added`, `### Changed` or `### Fixed`. Include the PR number in parentheses, for example `(#123)`, to replace its automatic entry. Keep each bullet on one line. Unchanged bullets from the previous release are omitted.

For changes without a highlight, Git supplies up to ten recent first-parent commit titles touching `src/` or `assets/` since the previous release source. A comparison link covers every change, including dependencies, packaging and CI. Mention important changes outside those directories explicitly in the changelog. The preview and published notes share the installation instructions, signing warning, screenshots and test link.

#### Copy the notes back to main

Publishing writes the release notes and highlight history only to the tagged tree. Afterwards, the **Prepare release notes for main** job pushes a `release-notes/vX.Y.Z` branch and links a pull request for you to open in its summary. Review and merge it so main stops listing shipped changes as unreleased. If the job fails, run `npm run release:sync` on a branch from an up-to-date main with all tags fetched, then open the PR yourself.

### Approval and credentials

Maintain the `release` environment with only the `main` branch allowed, the release owner as required reviewer and administrator bypass disabled. Allow self-review so the owner can approve their own merge. Store the PEM as the environment secret `CLOCKSTITCH_UPDATE_PRIVATE_KEY`. For an encrypted PEM, also set `CLOCKSTITCH_PUBLISH_PASSPHRASE`. Keep a secure offline recovery copy. Only the approved publisher step receives those values. It runs without installing dependencies or writing a key file. This signs the update manifest. Windows and Apple signing remain separate.

### Local publishing and rehearsal

The optional local path uses a normal desktop push build. On a clean release branch with the stable tags available, run the same planner before committing the version bump. It stages both package files, the changelog and the in-app history together. Choose `patch`, `minor` or `major` for the bump.

```sh
mkdir -p .cache
RELEASE_BUMP=patch GITHUB_OUTPUT=.cache/release-plan GITHUB_STEP_SUMMARY=.cache/release-preview.md node scripts/stage-release.mjs --plan
git diff --cached
```

Review the staged changes and the latest preview in `.cache/release-preview.md`. The version must be untagged and have exactly one non-empty changelog section. Once the release commit reaches main, a push runs CI. To publish that version, run the following from the trusted publishing checkout at the successful main commit, using GitHub CLI with release access. Replace `RUN_ID` with the Actions run number from the end of its URL. Use the run within seven days while the `main` installer artifacts are available.

```sh
npm run release:publish -- RUN_ID --publish
```

The publisher checks the run and commit, downloads the two CI artifacts into a new folder under `release/`, verifies their SHA-256 checksums and GitHub build provenance attestations bound to the release commit on `refs/heads/main`, and signs the update manifest. It tags the tested commit and attaches only the installers, checksums and manifest to the main repository's release. Use `--prepare` in place of `--publish` for a local rehearsal. Review `release-notes.md` in the printed directory before publishing. This preview stays local. The same Markdown supplies the GitHub release description.

Keep the publisher's Ed25519 key at `.publisher/updates-private.pem` outside version control and save a secure offline copy. Only the public keys from `src/update-key.json` ship with the app. Without a [backup key](#add-a-backup-key), losing the private key prevents existing installations from verifying new updates. The update signature is independent of Windows publisher trust and Apple notarization.

Publish exactly five files. Include `Clockstitch-Setup.exe`, `Clockstitch.dmg`, their two `.sha256` checksums and `clockstitch-update.json`. After publication, **Check public Clockstitch downloads** checks the live Mac and Windows links on clockstitch.com, the latest release tag, the signed update and its expiration, and both checksum files. It follows the versioned download paths used by the app and hashes the public installers without saving or executing them. The hosted publisher calls this read-only workflow after approval and publication. A release published locally triggers it through the GitHub release event.

If this check fails, the release may already be public. Inspect the public assets and rerun the download check alone from Actions or run `npm run release:verify -- --tag v0.8.0` with the intended tag. Do not republish or move a tag to retry verification.

The existing daily dependency workflow has a separate job that runs `npm run release:verify -- --metadata-only`. It checks the same links, signatures and checksum files without transferring installer bodies. The job annotates offers with 14 days or less remaining, fails on expiry and never signs or renews an offer. Plan an approved release before expiration.

### Verify where an installer came from

GitHub records which workflow run built each installer. Anyone with GitHub CLI can check a downloaded file:

```sh
gh attestation verify Clockstitch.dmg --repo clockstitch/clockstitch
gh attestation verify Clockstitch-Setup.exe --repo clockstitch/clockstitch
```

This shows that the file was built by this repository's workflow. It does not add Apple or Windows publisher trust.

### Immutable releases and protected tags

Publishing works with GitHub [immutable releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases) and with a tag ruleset that blocks updating and deleting `v*` tags. The publisher creates each tag once and never moves it. `gh release create` uploads all five files to a draft and then publishes it. The later checks only read, and an expiring offer is replaced by a new release, never by a new file on an old one. Do not restrict tag creation for the publisher.

With both enabled, a mistake after publication needs a new version. A failed upload leaves a tag without a release. Create the matching release from the verified files or leave the tag and publish the next version.

## Withdraw a release

Always roll forward. Installed copies never move back to an older version, so the fix for a bad release is a higher version.

1. Stop new downloads. Mark the last good release as the latest, for example `gh release edit v0.11.0 --latest`. Do not delete the bad release or its tag.
2. Publish the fix as a new version. If the fix takes time, publish the last good code again under a higher version. It must open databases already upgraded by the bad release, so keep its migrations.
3. Run **Check public Clockstitch downloads** after each step.

Step 1 has these effects until the new version is out:

- Copies that never saw the bad release are offered the last good one.
- Copies that saw it but have not downloaded it say that it is no longer the latest release and wait for a newer one. Versions up to 0.11.0 show "Update information expired" instead.
- Copies that finished downloading it can still offer **Restart to update** until Clockstitch closes. A withdrawn release cannot recall that file.
- Copies already running it stay on it.

Clockstitch saves the newest version it has verified before downloading the installer. This is deliberate. Anyone who can replay an older signed manifest can also stall a download, and with automatic downloads off there may be no download. The cost is that copies that only saw a withdrawn version wait for the next one.

## Failed starts after an update

On a Mac, the update helper keeps the previous app until the new version has opened the database and loaded its window, or the user quits it normally. If the new version is refused or exits first, the helper restores the previous app and opens it with an explanation. There are three limits:

- If the new version already upgraded the database, the previous one could not open it. The helper then keeps the new version, changes no data and shows a notice with the releases address. The **Before update** backup stays in the Backups folder.
- The helper waits ten minutes and never stops a running app. If the new version hangs for longer, the previous app stays in a hidden `.clockstitch-update-` folder beside it. A later healthy start in Applications removes that folder after a day.
- The version being replaced supplies the helper, so this protects updates from the first release that includes it.

Windows Setup restores the previous version only if replacing the files fails. It removes the previous version before starting the new one, so a Windows build that fails at startup needs a manual reinstall. Waiting for a healthy start there would need Setup to stay open, watch the new process and undo registry and shortcut changes. Do not add that without testing on Windows x64 and ARM64.

## Signing and key rotation

The macOS 15 ARM build verifies the tool bottles listed in [ci-tools.mjs](scripts/installers/ci-tools.mjs) before extraction. Update those hashes after reviewing upstream changes. Installer jobs are independent of the update signing key.

An encrypted PKCS#8 Ed25519 PEM is supported. Supply its passphrase only to the publishing process using `CLOCKSTITCH_PUBLISH_PASSPHRASE` from your local secret manager. Keep both outside the repository. Never include a passphrase in the shell command or logs. Preserve a verified recovery copy before changing keys.

The publisher checks that **Check workflows with zizmor**, **Scan dependencies with OSV** and **Verify npm signatures** all passed in the candidate's own quality job. A nightly scan cannot qualify a release. If a check fails, review the [security checks](TESTING.md#security-checks) and run the full candidate again after resolving the failure.

The publisher requires a successful **Test direct upgrades** step in the same desktop run and checks the tagged public keys against the candidate. A missing tag, a changed tag commit or an empty set of shared signers stops the release. For a local run, fetch all release tags first. See [direct upgrade tests](TESTING.md#direct-upgrades).

Existing clients accept a single signature. Keep signing with a key trusted by **every** release from the minimum in [update-policy.json](scripts/update-policy.json), including users who missed the transition. **Verify only** checks public compatibility and reports how many keys qualify. The approved publish step also verifies the actual signature against that shared set before creating a tag. If no safe common signer remains, stop publishing and follow the rotation steps below. Never restore a compromised key to pass the check.

### Add a backup key

Ship a second public key before you need it. Its private key stays offline and never goes into GitHub.

1. On your own computer, run `npm run release:new-key -- /Volumes/YourDrive/clockstitch-backup.pem`. Choose a folder outside every Git repository and synced or shared folder. The command asks for a passphrase, saves the encrypted key to that new file and adds the public key to `src/update-key.json`.
2. Copy the file to a second offline device and store the passphrase separately.
3. Review and merge the change to `src/update-key.json`, then publish as usual with the current key.

Clients trust every key in that file equally, so protect the backup as carefully as the current key.

### Switch to the backup key

The backup can sign once every release from the minimum trusts it. Raise `minimumVersion` in `scripts/update-policy.json` to the first release that shipped the backup, in a reviewed PR. It must be a published version. Direct database upgrades are still tested from 0.5.0.

Raising the minimum cuts off older copies. They report that they could not verify the latest version and need a manual download, so first give people time to update and add a notice to the website and release notes. After a key is stolen, do this immediately instead.

1. Remove the lost or stolen key from `src/update-key.json` in the same PR, and add a new backup key.
2. Replace `CLOCKSTITCH_UPDATE_PRIVATE_KEY` and its passphrase in the `release` environment.
3. Publish soon after merging. The daily check reads the keys on main, so it fails until a release signed by the backup is public.

Installing that release is what revokes the old key on a computer. There is no separate revocation message. If one key could revoke another, a stolen key could disable the good one. If a key could only revoke itself, whoever controls the download channel could leave the message out, so it would not protect anyone.

The first signature covers the numeric version and platform hashes. A second signature covers those exact payload bytes, issuance and expiration in milliseconds. Clockstitch verifies both signatures for every release. Publish a fresh tested release before the 90-day deadline to keep automatic discovery available. Expiry never stops local tracking. Do not reuse tags.

A production release also requires Windows Authenticode with an RFC 3161 timestamp and Apple Developer ID signing, notarization and stapling for the app and image. The test workflow does not distribute trusted credentials or submit builds to Apple. Check the actual trust chain, ticket and upgrade on clean machines before changing the public test-build warning.
