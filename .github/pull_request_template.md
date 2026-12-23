## Change and reason

## What’s new

<!-- Keep one option and replace the prompt with details. -->

- **Queued automatically.** Link the unversioned entry in `src/ui/highlights.json` and its `Unreleased` changelog bullet. Mention any setup shortcut.
- **Updated existing highlight.** Name the ID you kept and describe the wording or shortcut change.
- **No highlight needed.** Briefly explain why.

- [ ] Reviewer checked the decision, stable ID and any affected shortcuts. The release workflow assigns versions.

## Verification

- [ ] Lint and formatting
- [ ] Unit, desktop, visual, performance and crash tests
- [ ] Relevant Windows and macOS checks, with any gaps explained
- [ ] No private data or signing material
- [ ] Any new entry in `scripts/advisory-exceptions.json` covers a build-only package, with its reason and expiry date reviewed

## Significant bugs or recurring review findings

<!-- Omit this section when it does not apply. Keep sensitive evidence private. -->

- Reproduction and test that failed before the fix
- Root cause and passing check
- Similar paths checked and decision on automated prevention
- Affected release and platform, who will recheck it and where the result will be recorded

## UI or data compatibility

Include representative screenshots with sample data when relevant.
