# pi-durable-inbox

Agents should be able to notify teammates reliably even across a restart.
Durable Inbox writes each message to disk before trying to deliver it, then
hands it to omp's native messaging API. omp can steer a busy agent or wake an
idle one without using the terminal's input buffer. The file remains available
if immediate delivery fails.

This is a library used by [Agentic Team](../agentic-team/README.md) and
[Watch](../pi-watch/README.md), not an extension to install on its own. It
provides:

- `MessageStore`: one file per direct message, atomic writes, no database.
  Direct inboxes live at `inboxes/<recipient>/<id>.md`. Identity validation
  is the consumer's concern; the store enforces body limits and read semantics.
  Direct messages may carry an optional shared broadcast ID and audience metadata (teams, and the names of agents selected explicitly) without changing
  their per-recipient identity or read-receipt behavior.
- `InboxDelivery`: watches a recipient's inbox and delivers unread messages
  through a caller-supplied native sender, never via terminal or user-input
  injection. Delivery format and sender identity are consumer hooks, so
  different packages keep different semantics over the same proven mechanics:
  deduplicated, offline-queued and delivered on startup.
- `sendNativeNotification`: sends a visible custom message with a
  package-specific renderer, always using `deliverAs="steer"` and
  `triggerTurn=true`. omp steers an active run and starts a new run when idle.
  Neither path uses `pi.sendUserMessage` or modifies the interactive editor.

## Development

```bash
npm run check --workspace=pi-durable-inbox
```
