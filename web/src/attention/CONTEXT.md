# Attention feed

Shows which agent sessions need a person, notifies through Chrome, and follows a session live with its reasoning. Read only: nothing here writes to a tool's folder.

## Flow

```text
session files --> <tool>Adapter --> attentionService --> feedStore --> notifier --+--> open page ---+--> sw.js --> notification
                                       (every 2 s)                                +--> empty push --+
session file  --> liveTimelines --> /api/attention/steps --> live view
```

| File | Job |
|---|---|
| `copilotAdapter.ts`, `antigravityAdapter.ts`, `claudeAdapter.ts` | One tool's files to session snapshots |
| `timeline.ts` | One tool's log entries to steps: user, reasoning, message, tool, approval, error |
| `attentionService.ts` | Runs the adapters, informs pages, sends a push when no page showed an alert |
| `feedStore.ts`, `localState.ts` | Order, snooze and done marks, files in `~/.jookoi-attention/` |
| `notifier.ts` | What deserves an alert, grouping, handing each alert out once |
| `webPush.ts` | Signed, empty pushes |
| `attentionRoutes.ts` | HTTP routes and their guards |
| `client/` | Browser files, copied as they are to `dist/attention/` |

To add a tool, write an adapter that implements `AttentionAdapter` (`types.ts`) and add it in `attentionService.ts`. For the live view, also add its log format to `timeline.ts` and its path to `liveTimelines.ts`.

## States

| State | Meaning | Notification |
|---|---|---|
| `approval`, `question` | Blocked on a person | Once per wait, stays on screen |
| `review` | Turn ended | Grouped, at most one per 5 minutes |
| `maybe-waiting` | A Copilot tool call runs for over 60 s | None |
| `running`, `idle` | Working, or nothing to report | None |

## Config

`~/.jookoi-attention/config.json` is optional and read at start. `JOOKOI_ATTENTION_HOME` moves the folder.

```json
{ "push": true, "preview": true, "tools": { "antigravity": { "source": "off" } } }
```

`push: false` keeps everything on this machine and needs an open tab. `preview: false` leaves session text out of notifications.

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
