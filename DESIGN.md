# Clockstitch desktop design

Clockstitch brings the project list, mini timer and timeline together. Start work in **Timers**, make a quick change from the tray or menu bar, then review the day in **Time entries**. [Browse all dark-mode screenshots](screenshots/README.md).

## Clockstitch artwork

The [app icon](assets/mark.svg) has 12 hour marks and four shorter minute marks between each pair. The [Mac menu bar icon](assets/trayTemplate.svg) uses a monochrome version so macOS can tint it. Run `npm run build` to generate the Windows and Mac icon files in `build/`.

Use the [organization avatar](assets/github-avatar.png) at 900 × 900 pixels and the [repository social preview](assets/github-social.png) at 1280 × 640 pixels. The avatar fills the square so GitHub can crop it.

## Timers

![Two active timers and two projects ready to start](screenshots/timers.png)

Drag projects into the order you use them and start a timer beside its name. A running timer shows its note, and the pencil opens it for corrections. When another project is active, [choose whether to switch or keep both](screenshots/switch.png). Stop one project directly or confirm **Stop all**. In a [small window](screenshots/narrow.png), the layout keeps names and controls visible and lets the list scroll.

## Mini timer

<img src="screenshots/quick.png" width="404" alt="Mini timer with two active projects and Start and Stop actions">

Click the Windows tray or Mac menu bar icon. Click a project name to edit it, use the arrows to open the full window, or hide the panel with the chevron or Escape. Running timers continue when the panel closes. [See all six states](screenshots/README.md#mini-tracker).

## Time entries

![Timeline showing overlapping timers in separate rows](screenshots/day.png)

**List** holds the session history. **Timeline** shows when projects overlapped. Click a block to edit its duration. If short sessions are too close together, a [numbered control](screenshots/grouped.png) lets you choose one.

[Add time](screenshots/add-time.png) and Edit time use the same hours and minutes fields. Add a start time, date or note if needed. To fix a past entry, [change its duration](screenshots/edit-time.png) or [adjust the exact times](screenshots/adjust-time.png).

The duration preview keeps the original start when possible. If the new end would be in the future or overlap another entry on that project, the editor tries an earlier start and keeps the original end. If neither fits, choose the suggested maximum or enter exact times.

## Projects and reports

[Manage active projects](screenshots/projects.png) or [restore archived projects](screenshots/archived.png). Archiving preserves past entries.

![A week's daily bars, elapsed time and project totals](screenshots/reports.png)

Use the arrows to move one day, week or month. Select the date range to [choose a week](screenshots/week-picker.png). Select a day in the weekly chart to see its projects. Tracked hours lead the summary. A note appears only when timers overlap. If three projects run from 9 to 10, the report shows three tracked hours with one hour elapsed and two hours of overlap. In Project mix, the donut and expandable rows share the selected metric, currency and percentages.

Week opens with stacked bars and Month with a six-month line graph. Both views keep the metric and graph controls in the same order. Switch between **Bars** and **Lines** without changing the metric or project selection. Both charts are visible by default. **Hide chart** makes room for the project list. Each view remembers its graph style and visibility separately. **Compare hours** pairs tracked and billable time in the chosen style.

Choose [Billing or Budget](docs/guide.md#project-billing-and-hour-budgets) in the project editor, or go straight to either section from the project list. Timers show remaining time and the mini timer flags warnings. Month shows a six-month trend and project shares. Compare tracked and billable hours or select a currency for estimated earnings. Week and **6-month trend** share the chart controls and details in one project list. The colored checkbox changes chart visibility. The name or arrow opens the project. Hover or focus previews the date and total on the chart. The list, sort order and budgets follow the selected report until a click or Enter changes it. The chart moves above the list in narrow windows. Projects that only appear in earlier or later months have a shortcut under **Other months**. The total includes every project. With more than five series, **Top 5** restores the default selection after a change. In stacked bars, gray represents hidden projects. The current month also includes a month-end projection. Project rows start collapsed. Expand one in Day to see individual entries or in Week and Month to see its budget period, usage chart, alert thresholds and daily totals. The budget bar remains visible when the row is closed and identifies the hours it counts when billing is enabled. **Review overages** takes you to the first unresolved decision.

## Settings and local access

Choose the theme and first day of the week in [Settings](screenshots/settings.png). [Manage local backups](screenshots/backups.png) or connect a client under [Integrations](screenshots/connector.png).

![A local request to create a new project](screenshots/permission.png)

[Connect an assistant](docs/guide.md#connect-an-assistant) with a message to paste or a local MCP configuration. [Review permissions](screenshots/assistant-choose.png) before connecting. **Ask every time** is selected by default. Access starts when you confirm and stops when you disconnect the last assistant. Review [recent activity](screenshots/assistant-activity.png) and undo automatic changes while the records are unchanged.

## Original concepts

The [archived design export](docs/design/Clockstitch.html) preserves the three earlier concepts and can load external scripts. The installed app uses bundled assets. See [desktop test coverage](TESTING.md) for what has been verified.

## Product references

| Product | Design idea |
| --- | --- |
| [Toggl Track](https://support.toggl.com/en-us/article/favorites-lmebfy/) | Put frequently repeated work one click away. Use project names as the saved targets. |
| [Clockify for Windows](https://clockify.me/help/apps/windows-desktop-app) | Keep a mini timer nearby. Let people fix individual entries afterward. |
| [OfficeTime](https://officetime.net/help/using-multiple-timers/) | Support concurrent timers. Ask before running multiple timers and keep all controls in one window. |
| [Timery](https://timeryapp.com/) | Make saved timers available on a compact desktop surface. |
| [WorkingHours](https://workinghoursapp.com/help) | Start with a simple project or task and add detail when needed. |
| [Timing](https://timingapp.com/help/time-entries) and [its MCP integration](https://timingapp.com/help/mcp) | Use visual review and explicit access to a local tracker. Keep automatic activity collection out of scope. |
