# Changelog

## Unreleased

### Added

- Fix a running timer without stopping it. Change its project, start or note, enter when you really stopped, or discard it. (#62)
- Undo your last start, stop, switch, edit, deletion or discarded timer from the message that follows it. (#62)
- Mark a period as billed in Reports to keep its hours and amounts unchanged, and see the difference if an entry changes later. (#62)
- Report on any dates up to a year with **Custom** in Reports, choose which projects to include and add notes to the CSV. (#62)
- Search time entries by note, project and date, and choose **Start again** to reuse a project and note. (#62)
- Remove time you were away, or stop the timer when you left. Turn on **Ask about idle time** to be asked sooner. (#62)
- Ask your assistant to add a note when it logs time or stops a timer. Get totals for this month or any dates up to a year, and check how much of an hour budget is left. Existing assistants can read hour budgets after you update. They can’t read notes, rates or earnings. (#60)
- Get a reminder when a timer runs longer than you expect. Choose a limit in **Settings → Time tracking**. Connected assistants see the reminder in their next reply, and an optional hook wakes Claude Code so it can carry on or stop the timer with a note. Clockstitch never stops a timer by itself. (#61)
- Install the Clockstitch plugin for Claude Code with one command from **Settings → Integrations** to get those wake-ups without editing a settings file. The copied hook still works. (#63)
- Assistants can list time entries, add a note when they start a timer and change an entry’s note. Undo several of an assistant’s changes at once. (#62)
- Set up Claude Desktop, Cursor and VS Code from **Integrations**. (#62)
- Open the mini timer from any app with your own shortcut, and choose a 12-hour or 24-hour clock. (#62)
- See and edit notes on running timers, enter an end time in **Add time**, filter long project lists and delete projects without time entries. (#62)
- Choose **Remember my choice** to always switch timers or run them together, and change it later in Settings. (#62)
- Create a project, add time, search and move between pages with new shortcuts. **Help → Keyboard shortcuts** lists them all. (#62)
- Turn off **Download updates automatically** to choose when each update downloads. (#62)
- **Copy diagnostics** gathers recent crash and storage errors for a bug report. It leaves out project names and notes, and nothing is sent. (#62)

### Changed

- Billing days use a saved time zone, so travel no longer changes past amounts. Changing the first day of the week no longer changes past weekly budgets. (#62)
- Archived projects keep their past amounts in reports. (#62)
- Desktop alerts are on for new budgets. Errors and budget alerts stay until you dismiss them. (#62)
- You have three minutes to approve an assistant’s request. A notification replaces the window that took over your keyboard, and unrelated changes no longer cancel the request. (#62)
- An assistant with routine access needs approval after 100 changes in an hour or 300 in a day. (#62)
- Clockstitch asks before discarding unsaved changes in a form. (#62)
- Automatic backups also keep one copy per hour for the last 48 hours. (#62)

### Fixed

- Damaged data is reported as damaged, with your latest backup offered, instead of as a lack of disk space. (#62)
- Stopping a timer after the computer’s clock moved back keeps the time it counted. (#62)
- A backup folder that stops responding no longer holds up reports, restores or quitting. (#62)
- Importing a CSV exported while a timer was running recognizes the original entry. (#62)
- A currency that an update no longer lists no longer stops Clockstitch from opening. (#62)
- On Mac, the previous version returns if an update fails to start. (#62)
- A withdrawn release is explained in Settings instead of shown as a failed update. (#62)

## 0.11.0

### Added

- Drag projects into any order in **Projects**, or focus a project’s handle and use the arrow keys. Timers, the mini timer and number shortcuts follow the same order. This replaces pinning: pinned projects stay at the top until you move them.

### Changed

- Archive a project from its row in **Projects**. Clockstitch asks you to confirm before archiving, and a restored project returns at the bottom of the list.
- What’s new adds each minor release’s highlights to the current page. Only a major release starts a new page.

### Other changes

- Reorder projects by drag and drop, confirm archiving, keep What's New per major version (#55)

[View all changes on GitHub](https://github.com/clockstitch/clockstitch/compare/50fa7c0fb460b9cbf8b481e502dbfda5a3979d59...9ccaf4d22c59c16d2f7641dde1351a5006d0c20b)

## 0.10.1

### Added

- Find project billing and assistant setup in What’s new. Browse the expanded 0.10.0 highlights alongside the newest changes.
- Choose from 12 colors and 24 icons, preview your selection beside the project name and see it in the mini timer. New projects suggest a color unused by active projects when available. (#48)

### Other changes

- Support two featured banners and restore Clockstitch 0.10.0 highlights (#53)
- Save window state atomically during resize and move (#52)
- Stream backups and CSV exports, narrow budget reads and speed up navigation (#47)
- Check desktop alert permissions on macOS and Windows (#50)
- Harden security across backups, assistants, updater, Windows CLI, and CI (#49)

[View all changes on GitHub](https://github.com/clockstitch/clockstitch/compare/fe8f012c88cef0b372e9fcb136aa4bca04fbf67f...50fa7c0fb460b9cbf8b481e502dbfda5a3979d59)

## 0.10.0

### Added

- See tracked hours, budgets and time exports without billing controls when no active project is billable. Enable billing in a project to reveal rates, earnings and billing exports.
- Choose a rate, currency and rounding rule for each billable project. Set effective dates, preview billable time and override individual charges without changing your time entries.
- Set an hour budget, see remaining time while a timer runs and choose whether to warn, flag extra hours for review or cap billable hours.
- Switch between bars and lines in Week and Month. Each remembers its graph style and whether you hid the chart. Compare tracked and billable hours, explore earnings by project or select a day or month for details.
- Expand a project in Day to see individual entries. In Week and Month, expand a project to see budget usage, alert thresholds and daily totals. (#45)
- See six months of trends and check each project’s share. Export a billing CSV or hide financial amounts to share hours only.
- Open **Settings → What’s new** to browse release history and go straight to assistant or backup setup. A small dot marks unread highlights. (#43)

### Changed

- See one tracked total in Timers, Timeline and Reports. A note explains any overlapping time. **View today’s report** opens Day directly.
- Use one project list in **Week** and **6-month trend**. Preview a date on the chart while keeping the list on the selected report. Choose **Top 5** to restore the default chart selection.
- Select a slice in **Project mix** to expand that project in the list. The list now shows percentages alongside the hours and budgets.
- Choose **Apply changes from** to date billing or budget edits. **View history** shows past, current and scheduled settings.
- See recorded seconds when editing short entries. Time entries label shared billable hours as a day total and show how many entries contributed.
- When a longer duration would end in the future or overlap another entry on that project, the editor previews an earlier start or offers the longest duration that fits.

### Other changes

- Speed up timers, reports, backups and CSV previews on large histories (#46)
- Verify Clockstitch public downloads and warn before update expiry (#36)

[View all changes on GitHub](https://github.com/clockstitch/clockstitch/compare/6667032c0cf825e3ec17da34865d28a501cae38e...fe8f012c88cef0b372e9fcb136aa4bca04fbf67f)

## 0.9.0

### Added

- Skip releases and keep your time entries. Clockstitch saves a verified **Before update** backup before upgrading the database and rolls back the changes if an upgrade fails. (#27)

### Changed

- Choose an assistant and its permissions before enabling access. Older setups without a named connection need fresh instructions from **Settings → Integrations**. (#26)

### Fixed

- Windows now waits briefly if another program is using the Clockstitch executable during uninstall. If Windows still blocks removal, the app stays installed so you can try again. (#29)

### Other changes

- Expand Clockstitch test coverage and prevent duplicate backup restores (#23)

[View all changes on GitHub](https://github.com/clockstitch/clockstitch/compare/9cd75335b4b7a9d588913c72bff4b5bcb1f49dc2...6667032c0cf825e3ec17da34865d28a501cae38e)

## 0.8.0

### Changed

- Clockstitch downloads updates in the background. Choose **Restart to update** when you’re ready. Timers keep counting. (#25)

[View all changes on GitHub](https://github.com/clockstitch/clockstitch/compare/3e14160dc19e82b0b1db11954690d2fdbd9391b7...9cd75335b4b7a9d588913c72bff4b5bcb1f49dc2)

## 0.7.0

### Added

- Connect multiple assistants on Windows or Mac with guided setup and an optional Clockstitch skill. Set permissions for each assistant, review recent activity and undo automatic time entries. See the [Windows walkthrough](https://github.com/clockstitch/clockstitch/blob/main/docs/grok-bot-windows.md). (#19)

[View all changes on GitHub](https://github.com/clockstitch/clockstitch/compare/89a017a89d78c4cb13de1fbb66cbcc4483b22572...3e14160dc19e82b0b1db11954690d2fdbd9391b7)

## 0.6.0

### Added

- See your installed version in Settings. Choose **Install update** to update and restart Clockstitch on Windows or Mac. Active timers keep counting. (#7)
- Save a second copy of verified backups in a OneDrive or Google Drive folder. (#3)

### Changed

- Pinned projects no longer show a second label below the project name. (#17)

### Fixed

- Deleting a time entry from another screen now shows a confirmation. (#6)
- Keyboard navigation and high-contrast controls are easier to use. (#2)

[View all changes on GitHub](https://github.com/clockstitch/clockstitch/compare/f7a2b5fb47d75a047be39fcfdb44a4afd2708a21...1e98779ad3eaa77093170b50b8f4d5b0f0787018)

## 0.5.0

Track several projects at once on Windows or Mac. Clockstitch keeps your time entries and backups on this computer. You can work offline without an account or a separate database installation.

### Tracking time

- Move between Timers, Time entries, Projects and Reports from the top of the window. Find your history under **Time entries → List**, or use **Timeline** to see overlapping work.
- Open the mini timer from the system tray or menu bar. Select a project name to edit it. The panel opens when its contents are ready. The chevron and Escape hide it while your timers continue.
- Click the pencil by a running timer to write a note. Keep your draft when a timer stops elsewhere or a shortcut opens another view.
- Use **Add time** to enter hours, such as `1.5` or `1:30`. Choose the start time, change the day or add a note when needed. Edit existing durations in hours and minutes or adjust exact times.
- Choose an entry when short blocks crowd together on the timeline. Cancel a deletion to keep your draft. Undo a recent deletion while the project is active and the data is unchanged.
- Week arrows move seven days. Click the range to pick a week. Turn on **Settings → Start weeks on Sunday** to change the default Monday start in Reports and local connector summaries.

### Desktop and accessibility

- Choose System, Light or Dark in Settings. The app, mini timer and installers use the Clockstitch dial with 12 hour marks and 48 minute marks. Start and Stop colors match across windows.
- Restore window position and size, launch hidden at login when enabled, and review running timers after a long lock or sleep.
- Use clearer keyboard focus, zoom commands, improved contrast and local time formats. The project list adapts to narrow windows. Timeline labels and grouped entries adjust as you resize the window.
- The mini timer loads on first use. When seconds are hidden, the clock refreshes as minute totals change. Windows Setup offers an optional desktop shortcut and remembers when you remove it.
- Clockstitch waits for you to unlock the computer before asking about time tracked during sleep. Pending backups get up to eight seconds to finish on exit.

### Data and updates

- Preview a backup before restoring. Delete individual manual and safety copies with confirmation. Automatic copies follow retention rules.
- CSV preserves entries that started and stopped in the same millisecond. Import skips matching running timers and records other exported timers as finished entries. Restore and CSV import keep safety copies. Invalid backup contents, incompatible databases and invalid CSV records are rejected before replacement.
- Choose **Settings → Open data folder** to find your files. Clockstitch stores your data in SQLite under Local App Data on Windows and Application Support on macOS.
- If your version is current, update checks keep working after the signed download window closes. If a newer offer has expired, choose **Open releases** to get the installer from GitHub. Follow installer download progress in Settings. Slow downloads can continue while data is arriving. Future update notices require a signed validity period, and platform-specific installer hashes are verified.
- Local connector requests expire even after sleep. Changes and CSV transfers require approval. Integration setup lives in **Settings → Integrations**.
