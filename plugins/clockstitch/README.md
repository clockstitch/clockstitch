# Clockstitch for Claude Code

Wakes Claude when a [Clockstitch](https://github.com/clockstitch/clockstitch) timer runs longer than you expect. Claude checks whether the work is still going on, then carries on, stops the timer with a note, or asks you. The plugin also includes the Clockstitch skill for logging time and reading totals.

You need the Clockstitch desktop app on Mac or Windows and Claude Code 2.1.292 or later.

1. In Clockstitch, turn on **Settings → Time tracking → Long timer reminders**.
2. In **Settings → Integrations**, connect Claude Code and choose **Set up**.
3. Open **Wake Claude about long timers**, choose **Copy plugin command** and run it in Terminal or PowerShell.
4. Start a new Claude Code session.

The command includes a private reference to your connection. Don’t share it or commit it. Claude Code keeps it in its credential store.

The plugin has no program of its own. Its hooks run the helper that comes with the app, which talks to Clockstitch on this computer only. `claude -p` and the Agent SDK skip it. The plugin doesn’t add the Clockstitch MCP server, so connect that first with **Copy install command**.

To remove it, run `claude plugin uninstall clockstitch@clockstitch`. See the [guide](https://github.com/clockstitch/clockstitch/blob/main/docs/guide.md#wake-claude-code) for details.
