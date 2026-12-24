# Attention feed

Shows which agent sessions need a person, notifies through Chrome, follows a session live with its reasoning, and answers Claude Code from the page. Reading never writes to a tool's folder. The one exception is a click on **Turn on answers**, which adds two hooks to the Claude Code settings.

## Flow

```text
session files --> <tool>Adapter --> attentionService --> feedStore --> notifier --+--> open page ---+--> sw.js --> notification
                                       (every 2 s)                                +--> empty push --+
session file  --> liveTimelines --> /api/attention/steps --> live view
Claude Code   --> hook call, stays open --> claudeReplies <-- click or message on the page
```

| File | Job |
|---|---|
| `copilotAdapter.ts`, `antigravityAdapter.ts`, `claudeAdapter.ts` | One tool's files to session snapshots |
| `timeline.ts` | One tool's log entries to steps: user, reasoning, message, tool, approval, error |
| `attentionService.ts` | Runs the adapters, informs pages, sends a push when no page showed an alert |
| `feedStore.ts`, `localState.ts` | Order, snooze and done marks, files in `~/.jookoi-attention/` |
| `notifier.ts` | What deserves an alert, grouping, handing each alert out once |
| `webPush.ts` | Signed, empty pushes |
| `claudeReplies.ts` | Open questions and approvals, messages to a session |
| `claudeHookSettings.ts` | Adds and removes the two hooks in `~/.claude/settings.json` |
| `hooks/claude-message-hook.js` | Started by Claude Code after each turn, waits for a message |
| `windowFocus.ts` | Brings a session's window to the front, Windows only |
| `attentionRoutes.ts` | HTTP routes and their guards |
| `client/markdown.js` | Agent text to page elements, without ever parsing HTML |
| `client/` | Browser files, copied as they are to `dist/attention/` |

To add a tool, write an adapter that implements `AttentionAdapter` (`types.ts`) and add it in `attentionService.ts`. For the live view, also add its log format to `timeline.ts` and its path to `liveTimelines.ts`.

## States

| State | Meaning | Notification |
|---|---|---|
| `approval`, `question` | Blocked on a person | Once per wait, stays on screen |
| `review` | Turn ended | Grouped, at most one per 5 minutes |
| `maybe-waiting` | A Copilot tool call runs for over 60 s | None |
| `running`, `idle` | Working, or nothing to report | None |

## Answers and messages

Only Claude Code so far. Both use its [documented hooks](https://code.claude.com/docs/en/hooks).

| Hook | Use |
|---|---|
| `PermissionRequest` (HTTP) | Questions, plans and permission prompts. In an app such as Claude Desktop the prompt stays usable there, and the first answer counts |
| `Stop` (command, `asyncRewake`) | One waiting process per finished session. A message ends it with exit code 2, which starts a new turn |

- **Claude Code does not say when a prompt was answered in the session.** `claudeReplies.ts` sees it from the transcript or the status file and lets go of the call. A subagent has its own transcript in `<session id>/subagents/`, and the hook call names it (`agent_id`).
- **Unattended runs call the hook too.** `claude -p` never shows `waiting` in its status file, so its calls are let go after about a second. Only a `busy` session is treated like that.
- **An interrupted turn never asks for its message.** The page then shows it as not sent, and it is not sent later unless the person asks for it.
- **A form that just moved ignores clicks for 0.6 s**, so a request that slides under the pointer is not approved by accident.
- **A message arrives as hook output, not as typed text.** `MESSAGE_INTRO` says who wrote it, because Claude ignores instructions that seem to come from a tool.
- **Without the server nothing changes.** The hooks fail quietly and Claude Code asks in the session as usual.
- **Answers need a click on the page** (`Sec-Fetch-Site`). That stops other sites, but not a program running as the same user, which could edit the settings anyway.

## Config

`~/.jookoi-attention/config.json` is optional and read at start. `JOOKOI_ATTENTION_HOME` moves the folder.

```json
{ "push": true, "preview": true, "tools": { "antigravity": { "source": "off" } } }
```

`push: false` keeps everything on this machine and needs an open tab. `preview: false` leaves session text out of notifications.

## Setup

`node web/setup.js` installs, builds, starts and updates. It finds the running server through `/api/attention/server` and does not stop one that still has a message to send. On Windows it starts the server through WMI, because a program started by a terminal or an agent ends with it.

## Gotchas

- **Notifications belong to `localhost`.** `/attention` redirects there from `127.0.0.1`, because the browser stores permission per address.
- **Calls in `sw.js` run one at a time.** `getNotifications()` during `showNotification()` makes Chromium drop the new notification.
- **One event stream for all tabs**, in a shared worker. Browsers allow about six connections per site, so a stream per tab would block the app.
- **Claude Code reports its own state** in `~/.claude/sessions/<pid>.json`, with the fields of `claude agents --json`. The command is the documented interface, the file is not. If the file changes, the page shows `unknown-format`.
- **Antigravity waits are only in its database**, `conversations/<id>.db`. `transcript.jsonl` never shows them. The database format is undocumented, and unknown codes are reported as `unknown-format`.
- **Opening a database read-only still creates `-wal` and `-shm` files.** Without an existing `-wal`, `immutable=1` prevents that.
- **Copilot's `assistant.turn_end` fires after every model call**, not only at the end. A turn counts as finished when the last message asked for no tools, or after 20 quiet seconds.
- **Reasoning can be stored without readable text.** The live view says how many blocks are missing.
- **`question` can be a guess**: a finished turn whose last message ends with a question mark.

## Tests

`pnpm run build && pnpm run test:attention` uses made-up sessions from `test/fixtures.ts`. Push delivery and real sessions need a manual check: **Notification check** on the Attention page has a test button for each path.
