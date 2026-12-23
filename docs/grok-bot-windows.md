# Connect Grok Bot on Windows

Use the Clockstitch and Grok Bot desktop apps on the same Windows PC. Keep both open while you track time. The helper comes with Clockstitch. You can do the setup without opening a terminal or installing a plugin.

## 1. Choose your assistant

In Clockstitch, open **Settings → Integrations**. Choose **Connect an assistant** or **Add assistant** if you already have a connection.

Select **Grok Bot**. Keep the suggested name or enter a name you’ll recognize, like “Work timer.” Leave **Ask every time** selected for your first entry. Review what Grok Bot can read, then choose **Connect assistant**.

![Choosing Grok Bot with the suggested name](../screenshots/assistant-choose.png)

## 2. Send the setup message

Choose **Copy Grok Bot setup**. Switch to a private chat with your chosen bot in the Grok Bot desktop app, paste the message and send it. The message points to a profile on your PC. Keep it private.

When Grok Bot asks to run the Clockstitch check on this computer, review the command. It should use the Clockstitch helper and end in `check`. Choose **Allow once**. The check reads your permission and calendar settings without changing time or listing projects.

![Copying the message from Clockstitch](../screenshots/assistant-grok.png)

Return to Clockstitch and look for **Connected this session** next to your connection. That means Clockstitch received a valid request since it opened.

## 3. Log time

Try “Which projects can I log time to?” If the list is empty, ask “Create a project called Studio.” Review any request in Clockstitch.

Then try “Add 30 minutes to Studio for yesterday.” Use your own project and actual time. Clockstitch chooses a free interval and shows it for approval. Open **Recent activity** to verify the entry. If you need an exact start time, use **Add time** in Clockstitch.

![Trying a request and saving a private skill](../screenshots/assistant-skill.png)

**Optional skill.** Choose **Copy skill instructions** and send that message in the same chat. Ask Grok Bot to confirm it saved the private Clockstitch skill. Other bots on your account can use the instructions. They contain no connection code, profile identifier or project names. If a new chat needs a connection, open **Set up** and copy the setup message again.

## Choose how often to approve

- **In Clockstitch**, choose **Allow routine changes** for this connection if you want it to add time and notes, start and stop timers or create projects without asking each time. You’ll still review overlaps, edits, deletions and CSV transfers. After 100 changes in an hour or 300 in a day, Clockstitch asks about each one. You can undo an automatic change from the last 7 days in **Recent activity** while the affected records are unchanged.
- **In Grok Bot**, keep **Settings → Computer → Your computer → Ask every time** for local execution. Choosing **Always allow** gives every bot on the account permission to run local commands. This is separate from what Clockstitch allows.

Use **Add assistant** for each additional bot. Each has a separate name and permissions. **Disconnect** revokes one connection. Use **Disconnect all assistants** to revoke all connections. Local access stops when you disconnect the last one.

## If you get stuck

- **Still waiting for a request?** Check that both desktop apps are open on the same PC and that Grok Bot has permission to run this particular local command. The command connector under Connect apps runs on Grok’s cloud computer. A team policy may prevent local execution.
- **Missing or revoked profile?** Open **Set up** in Clockstitch and copy a fresh message. If you disconnected, create a new connection first.
- **Unsure if time was added?** Check **Recent activity** and **Time entries** before asking again.
- **Missing skill?** In Grok Bot, open **Connect apps**, select the connected count and enable Clockstitch under **Private skills** for that bot.

See Grok Bot’s official guides to [local execution and permissions](https://docs.grok.com/grok-bot/approvals-security-and-privacy), [saving private skills](https://docs.grok.com/grok-bot/skills-routines-and-automations) and [where MCP commands run](https://docs.grok.com/grok-bot/mcp).
