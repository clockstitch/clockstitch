<img src="assets/mark.svg" width="64" alt="">

# Clockstitch

**Let your AI clock in.** Clockstitch is a free desktop time tracker for people who work with AI. Ask Claude Code, Codex, Gemini CLI or Grok Bot to start a timer, log finished work or total your week. By default, nothing changes until you approve it.

Run a timer for each project on Windows or macOS, even when your agents work side by side. Each project gets its full time. When timers overlap, Clockstitch also shows how much time elapsed. Track time offline without an account.

[![Desktop CI](https://github.com/clockstitch/clockstitch/actions/workflows/desktop.yml/badge.svg)](https://github.com/clockstitch/clockstitch/actions/workflows/desktop.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-087959)](LICENSE)

[Work with your assistant](#work-with-your-assistant) · [Download](#download) · [Feature tour](#feature-tour) · [Screenshots](screenshots/README.md) · [Shortcuts](#keyboard-shortcuts) · [FAQ](#faq) · [Release notes](https://github.com/clockstitch/clockstitch/releases) · [Sponsors](#sponsors) · [Development](#development)

## Work with your assistant

| Ask | What happens |
| --- | --- |
| “Start a timer for Studio.” | Clockstitch asks you to approve, then starts the timer. |
| “Add two hours to Studio for yesterday.” | Clockstitch finds a free interval and shows you the times before saving. |
| “Where did my week go?” | Your assistant reads the total for each project. Nothing changes. |

1. [Install Clockstitch](#download) and keep it open on the computer where your assistant runs.
2. Open **Settings → Integrations** and choose **Connect an assistant**. Pick Claude Code, Codex, Gemini CLI or Grok Bot. Choose **Other assistant** for anything else that can run commands or local MCP servers on this computer.
3. Choose **Read only**, **Ask every time** or **Allow routine changes**, then follow the instructions for your app.

[![Three connected assistants, each with its own permission](screenshots/connector.png)](docs/guide.md#connect-an-assistant)

Every assistant has its own permission. Clockstitch always asks before overlaps, edits, deletions and CSV transfers. Review what each assistant did in **Recent activity**, where you can undo automatic changes while the records are unchanged.

Clockstitch doesn’t monitor your apps or agent sessions. You or a connected assistant start and stop each timer. Clockstitch leaves your notes out of its responses. Your assistant may send project names and totals to its own service.

[Setup and permissions](docs/guide.md#connect-an-assistant) · [MCP tools](docs/guide.md#connect-a-local-mcp-client) · [Grok Bot on Windows](docs/grok-bot-windows.md)

## Download

Choose the installer for your computer from the [latest release](https://github.com/clockstitch/clockstitch/releases/latest).

| System | Installer | Checksum |
| --- | --- | --- |
| Windows 10 or 11 · x64 or ARM64 | [Clockstitch-Setup.exe](https://github.com/clockstitch/clockstitch/releases/latest/download/Clockstitch-Setup.exe) | [SHA-256](https://github.com/clockstitch/clockstitch/releases/latest/download/Clockstitch-Setup.exe.sha256) |
| macOS 13 or later · Apple silicon or Intel | [Clockstitch.dmg](https://github.com/clockstitch/clockstitch/releases/latest/download/Clockstitch.dmg) | [SHA-256](https://github.com/clockstitch/clockstitch/releases/latest/download/Clockstitch.dmg.sha256) |

**These are test builds.** The Windows installer uses a self-signed certificate. The Mac app is ad hoc signed and hasn’t been notarized by Apple. Your computer may warn you or block installation. Check the installer against its SHA-256 file before opening it.

<details>
<summary>Verify the download and review installation warnings</summary>

Run the command for your system in the download folder. Compare the full hash with the one in the matching `.sha256` file.

- **Windows PowerShell** — `Get-FileHash .\Clockstitch-Setup.exe -Algorithm SHA256`
- **Mac Terminal** — `shasum -a 256 Clockstitch.dmg`

With [GitHub CLI](https://cli.github.com), you can also run `gh attestation verify <file> --repo clockstitch/clockstitch` to confirm that this repository’s workflow built the file. This does not add Apple or Windows publisher trust.

Stop if the hashes differ, your computer reports malware or an administrator blocks installation. Leave system protections on. You don’t need to install a certificate. For help with an unrecognized app, see [Microsoft SmartScreen](https://learn.microsoft.com/en-us/windows/security/operating-system-security/virus-and-threat-protection/microsoft-defender-smartscreen/) or [Apple’s guide to opening apps](https://support.apple.com/en-us/102445).

</details>

- **Windows** — Run Setup under your Windows account, then open Clockstitch from the Start menu.
- **Mac** — Open the disk image, drag Clockstitch to Applications and eject the image. Open Clockstitch from Applications.

## Feature tour

### Start your first timer

Choose **Create your first project**, enter a name, leave **Start timer now** checked and select **Create project**. To change the order, drag a project by the grip at the left of its row in **Projects**, or focus the grip and use the arrow keys. Timers and the mini timer follow the same order.

Open **Color and icon** to choose from 12 colors and 24 icons. Preview your choice beside the project name in [light](screenshots/project-light.png) or [dark](screenshots/project-dark.png) mode. The mini timer shows the same icon. New projects suggest the least used color among active projects.

[![Timers with two projects running alongside two stopped projects](screenshots/timers.png)](screenshots/README.md)

### Switch projects or run both

Click **Start** beside another project. Choose **Run both** to track them together or **Switch projects** to stop the first timer as the second starts. [See the choices](screenshots/switch.png). If agents are working on two projects at once, **Run both** gives each project its full time. Select **Remember my choice** to skip the question, or change it later under **Settings → When another timer is running**.

Open the [mini timer](screenshots/README.md#mini-tracker) from the Windows system tray or Mac menu bar. Closing the window, quitting the app or putting your computer to sleep leaves timers running. Use **Stop** or **Stop all** to finish tracking.

### Add or correct time

- **Missed a timer?** Choose [**Add time**](screenshots/add-time.png), select a project and enter a duration. Enter hours and minutes separately, or type `1.5` or `1:30` in Hours for an hour and a half. Review the suggested time range before saving.
- **Left a timer running?** Select the pencil beside it to change the project, start or note, enter when you really stopped under **Stopped at**, or discard the timer. For a finished entry, select it in **Time entries → List** or the [Timeline](screenshots/day.png), then edit the duration or choose **Adjust times**.
- **Stepped away?** If your computer was locked or asleep for 30 minutes, Clockstitch asks whether to keep the time, remove it or stop the timer when you left. Turn on **Settings → Ask about idle time** to be asked sooner.
- **Just stopped a 15-minute timer and meant to record 30 minutes?** Enter 30 minutes. If extending the end would run into the future or another entry on the project, Clockstitch previews an earlier start. If neither range fits, you can use the longest available duration or adjust the times yourself. Nothing moves until you save.
- **Made a mistake?** Choose **Undo** in the message after you start, stop, switch, add, edit, delete or discard. It takes back your last change until you make another or quit.
- **Looking for older work?** Choose **Search** in **Time entries** to find entries by note, project or date. Select **Start again** to track more time with the same project and note.

### Read your totals

Select **View today’s report** in Timers to open [**Reports**](screenshots/reports-day.png) for today. **Tracked hours** adds up your time across projects. If you track one project from 9 to 10 and another from 9:30 to 10:30, you’ll see **2 hours tracked**. A note shows **1 hour 30 minutes elapsed** and the **30 minutes** added by overlapping timers.

Choose **Day**, **Week**, **Month** or **Custom** for your own dates. In **Week** and **Month**, switch between **Bars** and **Lines**. Each view remembers your choice. Select a day on the weekly graph to see its projects. Click the date range to [pick another week](screenshots/week-picker.png). Weeks start on Monday unless you enable **Settings → Start weeks on Sunday**.

### Set a project rate or hour budget

If no active project is billable today, Clockstitch shows tracked time only. Use **Projects → Set budget** for hour limits and alerts. **Export time CSV** in Reports gives you tracked hours by project and date.

To start billing, select a project’s name in **Projects**, open **Billing** and turn on **Billable project**. Save to show billing across the app from the effective date. Each project can have its own rate and rounding rule. Tracking stays exact, even when five minutes rounds up to half an hour or down to zero.

Use **Reports → Month** to compare estimated earnings, see a month-end projection and review extra hours. For screen sharing, turn on **Settings → Billing → Hide financial amounts**. The [billing guide](docs/guide.md#project-billing-and-hour-budgets) explains effective dates, caps, privacy and exports.

## Keyboard shortcuts

| Action | Windows | macOS |
| --- | --- | --- |
| Start or stop a project in list order | 1–9 | 1–9 |
| New project | Ctrl+N | ⌘N |
| Add time | Ctrl+T | ⌘T |
| Search time entries | Ctrl+F | ⌘F |
| Open Timers, Time entries, Projects or Reports | Ctrl+1 to Ctrl+4 | ⌘1 to ⌘4 |
| Show or hide the mini timer | Ctrl+Shift+T | ⌘⇧T |
| Open Settings | Ctrl+, | ⌘, |
| Show keyboard shortcuts | Ctrl+/ | ⌘/ |
| Close a dialog or hide the mini timer | Esc | Esc |
| Hide the current window | Ctrl+W | ⌘W |
| Zoom in, out or reset | Ctrl+Plus, Ctrl+Minus, Ctrl+0 | ⌘Plus, ⌘Minus, ⌘0 |

Shortcuts work while Clockstitch has focus. Number keys work in the mini timer and on today’s **Timers** and **Timeline** views, except while typing or when a dialog is open. Turn them off in **Settings → Number shortcuts**. To open the mini timer from any app, set your own keys in **Settings → Mini timer shortcut**.

## FAQ

**Where is my data?** Choose **Settings → Open data folder**. Each computer has its own SQLite database and [automatic backups](docs/guide.md#local-backups-and-restore). You can [copy backups to OneDrive or Google Drive](docs/guide.md#copy-backups-to-onedrive-or-google-drive). Live timers don’t sync between computers.

**How do I move my work to another computer?** [Restore a backup](docs/guide.md#local-backups-and-restore) to replace the destination’s history, or [import a CSV](docs/guide.md#move-projects-and-entries-with-csv) to merge projects and entries. Both file types include your notes.

**How do I connect an assistant?** Open **Settings → Integrations** and follow the [setup instructions for your assistant](docs/guide.md#connect-an-assistant). Keep Clockstitch open on the same computer as the client.

**Why is my assistant offline?** Keep Clockstitch open. In **Settings → Integrations**, choose **Connect an assistant** or **Add assistant**. If you already have a named connection, choose **Set up** and copy fresh instructions. Older commands without a profile need a named connection. Your assistant must be able to run commands on this computer.

**How do I change the theme?** Choose **Settings → Appearance** and select **Light**, **Dark** or **System**.

**How do I update?** Open **Settings** to see **Current version** or choose **Check for updates**. Clockstitch downloads updates in the background, and you can keep working until you choose [**Restart to update**](screenshots/update.png). To choose when each download starts, turn off **Download updates automatically** in Settings, then select **Download update** when a new version appears. Timers keep counting through the restart.

If automatic installation fails, quit Clockstitch, close local clients and [install the latest release](#download).

**How do I uninstall?** Use **Installed apps** on Windows or move Clockstitch from Applications to the Trash on Mac. Your data and backups remain on the computer.

[Report a bug](https://github.com/clockstitch/clockstitch/issues/new/choose) · [Report a vulnerability privately](SECURITY.md)

## Sponsors

Clockstitch is free and open source. [Sponsor Clockstitch on GitHub](https://github.com/sponsors/clockstitch) to help pay for trusted Windows signing and Apple notarization, so the app installs with fewer security warnings. Sponsorships also support maintenance, testing and new features.

Sponsors who choose a tier with a listing appear here, if they’d like.

## Development

Use Node.js 24.6 and npm. From the repository root, install the dependencies and Electron runtime, then start the app.

```sh
npm ci --ignore-scripts
npm run runtime
npm start
```

Run `npm run test:all` for the local suite. See [release test results](TESTING.md#release-test-results) for the Windows and Mac installer checks and performance measurements.

[Contributing](CONTRIBUTING.md) · [Test guide](TESTING.md) · [Build and release](RELEASING.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
