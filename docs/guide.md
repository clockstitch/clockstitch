# Data and integrations

[Back to Clockstitch](../README.md) · [Release notes](../CHANGELOG.md) · [Screenshots](../screenshots/README.md)

## What’s new

Open **Settings → What’s new** or **Help → What’s new** for highlights and current setup shortcuts. **Release history** is read-only. Select a version or use **Newer** and **Older** to browse releases offline. Choose **Back to What’s new** to set up a feature.

A dot on Settings means there are unread highlights. Opening What’s new clears it on this computer. A backup warning takes priority over the dot. You can still open What’s new from Settings.

After an update, your first visit shows highlights since the version you last read. It may also show featured items and tips labeled with their earlier version. Reopen What’s new to see the full overview and current setup shortcuts.

## Skipping versions

Starting with Clockstitch 0.5.0, you can go straight to the latest release. When a database upgrade is needed, Clockstitch saves and verifies a local **Before update** backup and applies the missing changes in order. Running timers keep their original start times. If the backup fails, check free space and folder permissions and reopen Clockstitch. If an upgrade is interrupted, reopen the app to retry.

Find the copy in [**Settings → Manage backups**](../screenshots/backups.png). It contains the same time data and preferences as a manual backup. Connection credentials stay out of backups. If you restore a backup, reconnect your assistants. Older builds of Clockstitch cannot open a database with a newer schema.

## Correct a running timer

Select the pencil beside a running timer to change its project, start or note. If you forgot to stop it, enter the time under **Stopped at** to finish it there. **Discard timer** removes it after telling you how much time you’ll lose. You can’t move it to a project that already has a running timer.

To add a note without opening the editor, select **Add note** under the project in Timers or the mini timer. Press Enter to save or Escape to cancel. Stopping the timer in the same window saves the note. An unsaved note stays while you visit other pages.

If you close a form with unsaved changes, or archive a project while editing it, Clockstitch asks before discarding them. If an entry changes elsewhere while you’re editing it, choose **Keep my edits** or **Load new values**.

### Time away from the computer

When you return after 30 minutes locked or asleep with a timer running, Clockstitch asks what to do with that time.

- **Keep time** leaves the timer as it is.
- **Remove away time** ends the entry when you left and starts a new one from when you returned.
- **Stop when I left** ends the timer at the time you left.

**Settings → Ask about idle time** starts off. Choose 5 minutes to an hour to be asked after that long without keyboard or mouse input. A shorter setting also applies when the computer is locked or asleep. Calls and videos can count as idle. Clockstitch reads only how long ago the last input was.

### Undo a change

After you start, stop, switch, add, edit, delete or discard, the message offers **Undo** for about 10 seconds. Undoing a stop runs the timer again from its original start, so the time since counts. If you already marked the entry as billed, its charge stays and the time since is unbilled. Only your last change can be undone, and the offer ends when you quit or restore a backup. Assistant changes have [their own undo](#choose-what-each-assistant-can-do).

## Find past work

Choose **Search** in **Time entries**. Every word you type must appear in the note or project name. Capital letters and accents don’t matter. You can also choose a project, including an archived one, and dates. The dates use the day each entry started. The count and total cover every match.

**Start again** on a past entry starts a timer with the same project and note.

## Set your clock and shortcuts

**Settings → Clock** follows your computer or uses a 12-hour or 24-hour clock in the app. In **Add time**, choose **Set end time** to enter when you finished. With a start time, it fills in the duration. With a duration, it moves the suggested start. An end earlier than the start means the next day.

**Settings → Mini timer shortcut** opens the mini timer from any app. It starts off and needs at least two modifier keys and another key. If another app already uses the keys, Clockstitch asks you to choose different ones. **Help → Keyboard shortcuts** lists every shortcut.

## Delete a project

Open a project in **Projects** and choose **Delete**. You can delete only a project without time entries. Its rates, budget and billed work are deleted too, and this cannot be undone. Archive a project with time entries to keep its history.

## Project billing and hour budgets

Clockstitch shows tracked time only until you make a project billable. You can set tracked budgets, receive alerts and review extra time without billing.

To start billing, select a project’s name in **Projects**, open [**Billing**](../screenshots/project-billing.png) and turn on **Billable project**. Save your changes. When the effective date arrives, the **Billing** column in Projects and **Settings → Billing** appear automatically. Turning off billing for the last billable project or archiving it hides the column. Reports still show billing for dates when a project was billable, including archived projects.

Select the budget meter or **Set budget** to open [**Budget**](../screenshots/project-budget.png). Edit the project name in **Details**. Billing and Budget show the name in the title. You can switch sections and save all changes at once.

You can make a project billable without a rate or enter an hourly rate and currency to see estimated earnings. An empty rate leaves those hours unpriced. A zero rate is an explicit price.

Choose **Apply changes from** to set the start date for your edits. Billing and Budget share this date. **Current since** shows when the settings in use today took effect. **Next change** shows when the next saved settings will take over. Earlier work keeps its previous settings. Choose a future date to schedule a new rate, or an earlier date to apply settings to work you already recorded. Choose **View history** to load a past, current or scheduled version. If you have unsaved edits, you can still view the dates. Save or reset the edits before loading another version. Saving on an existing date replaces that version until the next saved date. Shared rounding defaults have their own history.

### Round billable time

**Settings → Billing → Default rounding** starts off. Each billable project can inherit that rule, choose its own or turn rounding off.

In **Projects**, open a project’s **Billing** cell. Choose **Round up**, **Nearest** or **Round down** to reveal **Increment** and **Round each**. Select **Time entry** or **Project day**. The preview compares both choices using the same three entries.

Choose a preset or a whole number of minutes from 1 to 1,440. Nearest rounds ties up. Six minutes rounds to ten with nearest ten. Five minutes rounds to 30 with round up to 30, or zero with round down to 30. Your timeline keeps the actual interval in every case.

| Rounding up to 30 minutes | Three calls of 5, 6 and 15 minutes on the same project and day |
| --- | --- |
| Project day | Add the 26 minutes, then round once to 30 minutes. |
| Time entry | Round each call separately, for 90 minutes in total. |

Tracked time splits at midnight in the billing time zone. With per-entry rounding, a call from 11:55 PM to 12:05 AM counts as five tracked minutes each day and one 30-minute charge on the start date, at that date’s rate. Project-day rounding groups each day’s share separately. Weeks and months add up the calculated charges without rounding them again. **Mark as billed** includes the whole charge with its start date, so a billed period can end the next day.

When adding or editing time, choose **Override** and enter whole billable minutes, including zero. **Reset to automatic** removes the exception. With project-day rounding, overrides appear separately as **Manual**. The other entries are rounded together.

In **Time entries**, select **By day** in the **Billable** column to see the calculation. When several entries share a charge, the most recent one shows the **day total** and the entry count. Earlier rows say **Included in daily total**. Select the count or that label to see the same calculation. For entries under a minute, the duration editor shows the recorded seconds even when the hours and minutes are zero. The list, timeline and editors show time only. Open **Reports** to see earnings and amounts pending review.

### Keep past amounts unchanged

**Mark as billed** on a report saves its charges as they are, for the projects you choose. Later changes to entries, rates, rounding or reviews won’t change those amounts. Stop running timers and review overages first. If you mark a period that includes today, time you track afterward stays unbilled, even if you extend an entry you already billed. Manual billable time counts once, even when an entry is partly in a billed period.

A row shows **Billed**, **Partly billed** or **Changed**. **Changed** means the entries inside the billed time differ from what you billed. Time added outside it shows as unbilled. Select **Show changes** above the list to see the difference. **Unmark** removes the saved charges and calculates them again from your current entries. If an assistant wants to add time to a billed day, Clockstitch asks you first and says why.

Billing dates use the **Billing time zone** in **Settings**. Clockstitch saves your computer’s time zone when you first set up billing or a budget, so travel doesn’t move work to another day or change past amounts. If your computer has only a fixed offset, Clockstitch saves that offset, such as UTC−3. If you change it, unbilled work is calculated again. When it differs from your computer’s time zone, Reports names it.

Changing **Start weeks on Sunday** affects weekly budgets from the next new week. Past weeks keep their dates. The shortened week in between keeps its full allowance.

### Watch a budget

In the project’s **Budget** section, enable **Hour budget** for a weekly, monthly, quarterly, custom or lifetime allowance. Custom ranges include both dates. Weeks use your week-start preference. Recurring budgets restart automatically. **Tracked hours** counts actual work. **Billable hours** measures calculated time before any cap so you can see how far over you went.

Under **Alert me at**, select a percentage to turn its alert on or off. Each choice shows when it will fire. For a 20-hour budget, the defaults of 80%, 90% and 100% mean 16, 18 and 20 hours. Choose **+ Custom**, enter a whole percentage from 1 to 100 and select **Add**. Repeat for up to ten different percentages in total. **Alert only when over budget** clears the percentages and keeps the first alert after you exceed the budget. **Use defaults** restores the three starting alerts.

While a timer runs, the meter previews what stopping now would use and can warn about the next billing increment. Use **Stop** on the project row to finish the timer. **Keep running** dismisses the warning.

Changing the limit starts a new set of alerts. If you’ve passed several thresholds, Clockstitch sends the most urgent alert once, then watches for later crossings. Editing a rate or reopening the app keeps the alert history for that period.

**Send desktop alerts** is on for new budgets, so you receive warnings while Clockstitch runs in the background. Alerts inside the app stay until you dismiss them. Select **Test alert** to check delivery without changing tracked time or using up a budget warning. If the alert doesn’t appear, check the app’s notification permission and your system’s focus settings.

- **Warn only** keeps the whole bill.
- **Flag for review** on a tracked budget highlights the extra time. Choose **Mark reviewed** to acknowledge it. Charges stay the same.
- **Flag for review** on a billable budget holds back only the excess. In **Reports**, select **Review overages** and choose **Bill excess** or **Exclude**. Use **Reopen review** to reconsider.
- **Cap billable hours** is available only for billable budgets. It limits billable time and preserves the entire tracked interval.

For example, 19 hours plus three six-minute calls gives 19h 18m tracked. Rounding each call up to half an hour gives 20h 30m calculated. Against a 20-hour billable budget at $100/hour, review shows $2,000 estimated and $50 pending. A hard cap leaves 20h billable and shows the extra 30 minutes separately.

### Read and share a report

Choose **Day**, **Week**, **Month** or **Custom** in **Reports**, then pick a date. When a project has billing or a budget, Reports opens on **Month** by default. With billing active, use **Tracked**, **Billable** or **Estimated** under **Hours compared** to sort projects. Select the same heading again to reverse the order.

**Custom** starts on last month. Click the dates to choose a range such as **Last 14 days** or **This quarter**, or fill in **From** and **To** and choose **Show dates**. Both dates are included, for up to 366 days. The arrows move by the same number of days, or by whole months when the range is whole months. Custom dates show totals and the project list without a chart.

Open **Report options** beside the export button to choose **Projects**. With none selected, the report includes them all. Archived projects appear when they have work in those dates. The choice applies to every period, the CSV and **Mark as billed**, and stays until you close the app.

**Tracked hours** adds up all projects. When timers overlap, a note shows how much time the overlap added. If the elapsed and tracked totals differ at minute precision, the note also shows the elapsed time. For example, two projects running from 9 to 10 give you two tracked hours and one hour elapsed.

Open a project row to inspect its details. Opening another project closes the first one. On narrow screens, expand a project to see its billing details. When billing is on, each budget bar says whether it counts tracked or billable hours. It shows the full amount over the limit. The review banner shows only the time still awaiting a decision.

- **Day** lists the individual time entries with their times, notes and durations. Select an entry to edit it. An overnight entry shows only the time worked on the selected day. The budget bar shows how much of the project’s allowance remains.
- **Week** and **Month** show the budget chart and alert thresholds inside the project row. Use **Daily breakdown** to open a day. Projects with budgets but no time in the report appear below the tracked projects.
- A budget follows its own reset dates. A weekly budget can include work from the previous month. The chart counts completed work through today or the end of the selected report, whichever came first. It includes time beyond a billing cap. The dates beside the thresholds show when usage reached each percentage of the displayed limit.

**Week** starts with **Bars** for each day. **Month** starts with **Lines** for the last six months. On a small screen, use the **Bars** or **Lines** dropdown to change the chart style. Use **Hide chart** to make more room for projects. **Show chart** or selecting a monthly chart brings it back. Clockstitch remembers chart visibility and style separately for Week and Month. Select a day on the weekly graph to open its report, or a month on the trend to update the totals and project list.

- Choose **Tracked** to see project hours, including overlapping timers. **Billable** reflects rounding and hard caps. **Earnings** is available when amounts are visible and the graph includes priced work. A gap means no priced work in that currency. A point at zero means a zero charge.
- Choose **Compare hours** to see tracked and billable time side by side as bars or as solid and dashed lines.
- Week and **6-month trend** use one project list beside the chart. On narrow screens the chart moves above the list. Select the colored checkbox beside a project to show or hide it on the chart. Select the name or arrow to open its details. Hiding the chart gives the list the full width of the report.
- When multiple projects contribute, up to five appear on the chart by default, ranked across the full week or six months. Use **Total only** or **Show all** to change them together. With more than five projects, choose **Top 5** to restore the default selection. The total includes every project. Hidden projects share a gray section of each stacked bar.
- Hover over a day or month, or focus it with the keyboard, to preview its date and total on the chart. Project hours, earnings and budgets stay on the selected report until you click or press Enter. Under **Other months**, select a project to visit the latest month it contributed to the chart.

On **Month**, choose **Project mix** beside **6-month trend** to see each project’s share of tracked hours, billable hours or earnings. The percentages appear beside the projects in the same list. Select a slice or a project row to open its details and highlight its share in the chart. Select it again to return to the total. Open **How totals are calculated** to check how overlap, rounding and budgets affect the totals.

Earnings charts compare one currency at a time. Running timers contribute tracked time. Unpriced work and pending billable overages stay out of earnings. Estimates do not record payments. For the current month, the projection uses each active project’s average calculated hours per calendar day through today, then applies scheduled rates and available billable allowances to the remaining days. There is no currency conversion.

When billing is inactive, **Export time CSV** saves tracked hours by project and local date for the selected dates. Overnight work splits at midnight. This summary leaves out notes unless you include them. Use **Settings → Data & backups → Export CSV** for all entries with timestamps and notes.

**Export billing CSV** uses the same calculations as the selected report. Calculated hours show time before a hard cap. Eligible hours are the portion included after caps, exclusions and pending billable reviews. Daily rounding produces a project-day row. **Billed status** says whether the work is billed, changed since billing or unbilled.

Notes stay out of report exports unless you turn on **Report options → Include notes in the CSV**. Check them before you share the file. A project-day row lists the different notes behind it. Notes turn off again when you leave Reports.

Select **Hide amounts** on Reports before screen sharing. This also turns on **Settings → Billing → Hide financial amounts**. Rates and earnings disappear, and you can still compare hours and budgets. **Export hours CSV** omits rates, currencies and monetary values. Turn amounts back on for a priced file. Full backups still contain rates. The ordinary [transfer CSV](#move-projects-and-entries-with-csv) keeps original timestamps and notes and omits billing details. Connected assistants do not receive rates, estimates or billing overrides.

## Local backups and restore

Open **Settings → Manage backups**. Clockstitch saves your work immediately in SQLite. It checks for changes at launch, every 30 seconds while running and when you quit. While a timer is active, it also makes an hourly backup. Backups require no account, network or background service. Each computer has its own history.

- **Back up now** saves a separate, verified SQLite file even while timers are running. It includes projects, archived projects, project order, time entries, notes, rates, billing rules, hour budgets, manual overrides, review decisions, billed charges and display preferences. After you set up a rate or budget, older versions of Clockstitch can’t open new backups.
- **Open folder** opens the `Backups` folder beside the local database. Clockstitch keeps the 10 newest automatic files, the latest one from each of the last 48 hours and the latest one from each of the most recent 30 days with backups. Manual, **Before update**, **Before import** and **Before restore** copies stay until you confirm deletion. Automatic copies are managed by retention.
- **Restore** previews a saved file. **Restore from file** opens a copy you moved elsewhere, including a backup from your other computer. Restoring replaces the local history. It does not merge two histories.

Check the date, project and time entry counts, and running timers before choosing **Restore backup**. A timer that was running in the backup ends at the backup time by default. Choose **Keep running** only if you want all the elapsed time since then counted. Restoring turns off local connector access. You can enable it again in **Settings → Integrations**.

Clockstitch verifies the backup again and saves a **Before restore** copy of your current work before making changes. If either check fails, it leaves your current records alone. To undo a restore, select the corresponding **Before restore** copy and review it. If some of your saved data is damaged, Clockstitch says so. Choose **Review latest backup**, or **Choose a backup…** if the app cannot open. After confirmation Clockstitch puts the damaged files in a separate `Recovery-` folder in the data directory and starts from the selected backup.

**Protect against drive failure.** The automatic files share the drive with the database. Use **Back up now → Open folder** and copy the new manual `.sqlite` file to a separate private drive periodically. The files include notes and any rates and have no separate encryption. Only restore files you trust.

### Copy backups to OneDrive or Google Drive

1. Set up your sync app and create a private folder on this computer. Use a separate folder for each computer. Backup files include notes and any rates and have no separate encryption.
2. In **Settings → Backup destination → Choose folder**, select that folder. Review the path and cleanup choice, then select **Save copies**. Clockstitch makes a manual backup immediately and copies new verified snapshots there. Earlier backups stay local.
3. Check **Last copied to folder** in Settings. This confirms a local file copy. Check OneDrive or Google Drive for upload progress. If the folder is unavailable or stops responding, Clockstitch keeps working locally and retries on its regular checks while the source files are retained.
4. To recover data, use **Settings → Manage backups → Restore from file**. The picker starts in the selected folder. Make the file available offline if needed. Check the preview before restoring.

Recommended cleanup keeps the five newest automatic copies and the last copy from each of seven previous active days, up to 12 per configuration. Only verified automatic copies tracked by this computer are eligible. Manual, before-import and before-restore copies stay until you remove them. With cleanup off, copies accumulate. **Stop copying** or switching to another folder ends retries and cleanup for the previous folder without deleting its files. The live database and local backup schedule stay on this computer.

[Backup list](../screenshots/backups.png) · [Restore preview](../screenshots/restore.png)

## Move projects and entries with CSV

**Settings → Export CSV** saves all projects, including archived and empty ones, and their time entries. It includes notes. Running timers export through the time of export. Exports preserve instant stops and timers started in the same millisecond as the export. Keep the `Running` column to import zero-length snapshots. Manually added entries need a positive duration. The file uses UTF-8, quoted fields and UTC timestamps. Protect it like a backup.

**Settings → Import CSV** lets you pick a file up to 64 MB and review counts before merging. Clockstitch matches projects by name, preserves existing settings, skips duplicate entries and imports sessions as stopped. A row exported from a running timer matches the entry with the same project, start and note, even if you have stopped it since. It rejects invalid dates, future entries and conflicts within a project, and names the record and dates that overlap. A failed import leaves the history intact. To undo a merge, open **Manage backups** and restore the **Before import** copy. Use a full backup to move preferences and active timers.

For a project list, use only the `Project` column. For time entries include both `Start` and `End` in ISO 8601 with a time zone. Blank dates and notes add a project without any time. Optional columns are `Note`, `Color` (0–11), `Icon` (0–23), `Pinned`, `Archived` and `Running` (flags use 0 or 1). Imported projects join the bottom of the list. `Pinned` is kept for older files and no longer changes the order. Example file

```csv
Project,Start,End,Note
Planning,2026-01-08T09:00:00-06:00,2026-01-08T09:30:00-06:00,Review
Research,,,
```

## Connect an assistant

Keep Clockstitch open on the computer where your assistant runs. Access stays off until you confirm a named connection. Your assistant may send command results to its service.

### Guided setup

1. Open **Settings → Integrations** and choose [**Connect an assistant**](../screenshots/integrations-off.png). Use **Add assistant** for a second connection. You can cancel without granting access.
2. Choose the assistant or **Other assistant**, check the name and review its permissions. The default is **Ask every time**. Choose **Connect assistant** to confirm. If you select **Allow routine changes**, confirm with **Connect and allow routine changes**.
3. Follow the instructions shown for your app. See the [Grok Bot walkthrough for Windows](grok-bot-windows.md). For another assistant that can run commands on this computer, paste **Copy setup instructions** into a private chat. For a local MCP client, use the [installation options below](#connect-a-local-mcp-client).
4. Look for **Connected this session** beside its name. This means Clockstitch received a request since launch. If you see no result, keep Clockstitch open and check the assistant’s local execution permissions.

Keep the setup for each connection private. Its profile selects a credential stored on this computer. Anyone who runs the copied command as you can use that connection’s permissions. If you move the app, choose **Set up** next to the assistant and copy fresh instructions. If you see a warning about an old connection code, remove `--connection` and its value or the `CLOCKSTITCH_CONNECTION` environment variable from your assistant’s setup and use the fresh instructions.

[Setup](../screenshots/assistant-setup.png) · [Multiple assistants](../screenshots/connector.png) · [Recent activity](../screenshots/assistant-activity.png)

### Choose what each assistant can do

| Permission | What happens |
| --- | --- |
| Read only | The assistant can list active projects, check running timers, list time entries and read totals and hour budgets. It can see that an entry has a note, but not what the note says. |
| Ask every time | Clockstitch asks you to approve each change within three minutes. |
| Allow routine changes | The assistant can add completed time and notes, start and stop timers and create stopped projects automatically. Clockstitch asks before overlaps, edits, deletions, CSV transfers and time added more than 14 days back. It also asks about each change after 100 in an hour or 300 in a day. |

Try “Add two hours to Studio for yesterday.” Clockstitch finds a free interval for that project, using the same rules as **Add time**. It asks before counting time that overlaps another project. Two entries on the same project cannot overlap. Your assistant may also ask for its own permissions.

Ask for a note to record what you did, such as “Stop Studio and note that the login fix is done.” The note appears in the approval request. When a timer stops, the note goes below any note already on it. Clockstitch removes line breaks and invisible characters. Notes hold up to 500 characters. Assistants can write notes but can’t read them back.

For totals, try “How many hours did I spend on each project in March?” or “How much of the Studio budget is left?” Assistants see project names, tracked hours and hour budgets. They never see rates or earnings.

When a request arrives while you’re working in another app, Clockstitch sends a notification without taking the keyboard. Select it to review the request.

**Recent activity** shows recent project and time changes from local clients. Choose **Show more** for older ones. Use **Undo** for an automatic change from the last 7 days while the affected records are still unchanged. Undoing a start removes the running session. Undoing a stop counts all time since the stop and removes the note that came with it. If that would count time for two projects at once, Clockstitch asks you to confirm. Undo is unavailable if the same project has a later entry or a timer started since the stop is still running. A new project must be empty to undo its creation.

To reverse a batch, choose **Undo several**. It removes one assistant’s automatic changes since a time you choose. It shows the counts first and leaves out records that have changed since. Timers that the assistant only stopped stay stopped.

**Disconnect** revokes one connection. If you have several, **Disconnect all assistants** revokes them together. Disconnecting the last assistant turns local access off. Your projects and time entries stay in place.

If an assistant retries an add-time request with the same ID on the same connection, Clockstitch returns the original entry and adds nothing. If you deleted or undid that entry, it says so and still adds nothing. Restoring a backup clears local activity and the record of previous requests.

**Having trouble?** Open **Set up** beside the assistant, expand **Can’t connect?** or **Local commands and permissions**, then choose **Test local helper**. This checks the connection on your computer without reading project data. Your assistant still needs to send its own request to show **Connected this session**.

**Upgrading an older setup?** Existing named assistants keep their permissions. If your old command has no profile, connect the app by name and replace the old instructions or MCP configuration. You can’t use an unnamed connection to read or change data.

## Get reminders about long timers

Turn on **Settings → Time tracking → Long timer reminders** to hear about a timer you may have forgotten. The limit starts at 2 hours and goes from 30 minutes to 12 hours. Reminders are off until you turn them on.

- **On your computer.** A notification asks “Still working on Studio?” when a timer passes the limit. Select it to open Clockstitch. Use **Test alert** to check delivery. Notifications wait while the computer is locked or asleep. After 30 minutes or more away, or the shorter time you chose for **Ask about idle time**, Clockstitch asks about the time you were away instead.
- **In your assistant.** Every connected assistant gets the reminder with its next successful reply. An idle Codex or Gemini CLI session can’t be woken.
- **In Claude Code.** An optional plugin or hook wakes Claude at the limit, even when the session is idle.

You get one reminder per timer and limit, and so does each connected assistant. Claude Code connections share one. Restarting Clockstitch doesn’t repeat it. Clockstitch never stops a timer by itself. The limit belongs to this computer, so backups leave it out and restoring one keeps your current limit.

### Wake Claude Code

1. [Connect Claude Code](#connect-a-local-mcp-client) and turn on **Long timer reminders**.
2. In **Settings → Integrations**, choose **Set up** beside Claude Code, open **Wake Claude about long timers** and choose **Copy plugin command**.
3. Run it in PowerShell on Windows or Terminal on Mac. It adds the Clockstitch marketplace from this repository and installs the plugin for your user account. You need Claude Code 2.1.292 or later. If it says one option isn’t set, that’s the helper folder. You can ignore it when Clockstitch is installed in its usual place.
4. Start a new Claude Code session.

The command contains your private connection profile, so keep it and your shell history private. Claude Code stores the profile in its credential store. The plugin adds the reminder hooks and the Clockstitch skill. It doesn’t add the MCP server from step 1.

**Prefer to edit your settings?** Choose **Copy Claude Code hook** instead and add it to `~/.claude/settings.json`. If the file already has `hooks`, add the `SessionStart` and `Stop` entries to it and keep your own. You only need the plugin or the hook. With both, Clockstitch keeps one waiting helper per session and sends one reminder.

At the limit, Claude checks whether the work is still going on. It carries on, stops the timer with a note, or asks you. Your permissions for that connection still apply. Each reminder is a short Claude turn that counts toward your usage. If several sessions are open, the one used last gets the reminder.

Either one runs a small background helper of about 50 MB in each open session and only works while that session is open. It stops within about 30 seconds of the session ending, and after 24 hours without a new turn. Runs of `claude -p` and the Agent SDK skip it, because they would wait for the helper before finishing. If you turned reminders on after starting a session, they reach Claude after its next turn.

If you move the app or connect Claude Code again, copy and run a fresh plugin command. It replaces the saved profile. To get a newer version of the plugin, run `claude plugin update clockstitch@clockstitch`. If you disconnect Claude Code, run `claude plugin uninstall clockstitch@clockstitch` or remove the hook from your settings.

## Connect a local MCP client

For [Codex](https://learn.chatgpt.com/docs/extend/mcp), [Claude Code](https://code.claude.com/docs/en/mcp) and [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/), choose the corresponding assistant and **Copy install command**. Run it in PowerShell on Windows or Terminal on Mac with the matching CLI installed. It registers a separate local server in the user's configuration. Keep the command private. Restart the client and ask it to check your Clockstitch timers.

For Claude Desktop, Cursor and VS Code, choose the assistant, then **Open in** that app. The app shows what it will add and asks first. If nothing opens, use **Advanced setup with MCP**.

For other local clients, choose **Other assistant**, then **Set up → Advanced setup with MCP → Copy MCP config**. Add the `clockstitch` server to the client’s existing `mcpServers` object, keeping other servers. For separate fields, use the exact command, arguments and environment from the configuration, including `CLOCKSTITCH_PROFILE`. If the server name is already taken, use a different server name in the client. Restart the client and call `running_timers`. The client must support local stdio servers on the same computer. Clockstitch has no remote endpoint.

| MCP tool | Helper arguments | What it returns |
| --- | --- | --- |
| Helper only | `ping` | Confirms the named profile works without reading data or marking the assistant connected. |
| `get_context` | `check` | Current access, today, yesterday, local time zone and first day of the week. Excludes project and timer data. |
| Helper only | `remind` | Used by the [Claude Code plugin and hook](#wake-claude-code). Waits until a timer passes your limit, prints the reminder to stderr and exits with code 2. |
| `list_projects` | `projects` | Active project names, IDs and timer status |
| `running_timers` | `status` | Running projects and UTC start times |
| `time_report` with `period` set to `today`, `week` or `month`, or with `from` and `to` dates | `report today`, `report week`, `report month` or `report FROM TO` | Start and end instants, elapsed milliseconds, project milliseconds and per-project totals. Local dates include both ends and cover up to 366 days. Weeks start on Monday unless **Start weeks on Sunday** is enabled in Settings. |
| `project_budgets` | `budgets` | Current hour budgets for active projects, with the period, whether it counts tracked or billable time, and limit, used and remaining milliseconds. Excludes rates and earnings. |
| `list_entries` with `from`, `to` and optional `projectId` and `limit` | `entries FROM TO [PROJECT_ID]` | Entries from up to 31 days, newest first, with IDs, UTC times and whether each has a note. Returns 100 by default and 200 at most, and says how many it left out. Includes archived projects. |
| `create_project` with `name` | `create "Project name"` | New project ID and stopped status |
| `add_time` with `projectId`, `date`, `minutes`, `requestId` | `add ID YYYY-MM-DD MINUTES REQUEST_ID` | Chosen UTC start, end, project ID and entry ID. Use whole minutes and a new alphanumeric request ID per addition. Reuse it on retries to get the original entry back. Accepts a note. |
| `edit_time` with `entryId` and `minutes`, `note` or both | `edit ENTRY_ID [MINUTES]` | After approval, changes a completed entry’s duration or replaces its note. Keeps its start. An empty note removes the current one. |
| `delete_time` with `entryId` | `delete ENTRY_ID` | After approval, removes the completed entry and its note. |
| `export_csv` | `export` | Counts after you choose a destination or a cancellation result |
| `import_csv` | `import` | Counts after local review or a cancellation result |
| `start_timer` with numeric `projectId` | `start ID` | The new entry and any timer stopped by a switch, or an unchanged status. Accepts a note. |
| `stop_timer` with numeric `projectId` | `stop ID` | The completed entry or an unchanged status. Accepts a note, which goes below any existing one. |

Add `--note "TEXT"` to the end of `add`, `edit`, `start` or `stop` to include a note of up to 500 characters.

While long timer reminders are on, a successful result can also include `reminder`, a short text with the project names, IDs and running time.

**Copy test command** gives a shell command for macOS or PowerShell on Windows. Replace the final `status` with the appropriate helper arguments. The MCP server and the command use the same local service. No client can choose the overlap policy on your behalf. Approval is single-use and expires after three minutes. Requests are canceled on disconnect, rejection, revocation or a local change that affects them.

## If your computer’s clock changes

Timers use your computer’s date and time. If the clock is set back while a timer runs and Clockstitch has been open since it started, stopping the timer keeps the time it counted and moves the start earlier. A message asks you to check the entry. If Clockstitch can’t tell how long the timer ran, it asks you to correct the clock or edit the entry. When your time zone changes, day and week totals update within a minute.

## Copy diagnostics for a bug report

**Settings → Copy diagnostics** copies the app version, your operating system and recent crash and storage errors. It leaves out error messages, project names, notes and folder paths. Nothing is sent. Read the text before you paste it into a report.

## Storage and access

Each computer has its own SQLite database. Only backup copies can be synced through a folder. Live timers and edits do not sync between computers. The system's local time zone determines day boundaries. Choose **Settings → Open data folder** to see the folder used by this installation.

- Windows uses `%LOCALAPPDATA%\Clockstitch Time Tracker\clockstitch.sqlite`.
- macOS uses `~/Library/Application Support/Clockstitch Time Tracker/clockstitch.sqlite`.

Keep the data directory private. The app uses the permissions of your OS account. The local helper starts accepting requests only after you confirm a connection. Each request needs a valid profile to read project names, timers, time entries, totals and hour budgets or request changes. The helper never returns the text of a note and offers no backup or restore commands. Other programs running as you may already have direct access to your files. The helper communicates through a per-launch local socket or named pipe.
