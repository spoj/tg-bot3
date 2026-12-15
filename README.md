# tg-bot3

Unified multi-chat Telegram gateway for coding agents (`agy`, `pi`, `codex`, `claude`, plus custom presets) over [letmeknow](https://letmeknow.dev), `hc` (`herdr-core`), and `hc-lmk` / `lmk`.

Every Telegram conversation `(chat_id, message_thread_id)` maps 1:1 to a `letmeknow` terminal address. Independently launched agents anywhere in your owner group talk through the same gateway as agent sessions spawned on demand via `hc-lmk` (attachable via `hc attach` / `hcm`, surviving bot restarts).

## Setup

Requires Node.js 24+, `hc`, `hc-lmk` + `lmk`, `letmeknow` 0.29+, and whichever agent harness(es) you use (`agy`, `pi`, `codex`, `claude`).

`config.json` (in the state directory, mode `0600`):

```json
{
  "token": "<BOT_TOKEN>",
  "cwd": "~",
  "lmk": {
    "letmeknow": "npx -y @letmeknow/cli@0.29",
    "owner": {
      "session": "<owner bridge fp>",
      "group": "<owner group id>",
      "chat": 123456789,
      "user": 123456789
    },
    "local": {
      "letmeknow": "npx -y @letmeknow/cli@0.29 --home /absolute/path/to/local-v18",
      "session": "<local-only bridge fp>",
      "group": "<local-only group id>"
    }
  }
}
```

Optional keys:
- `harness`: default harness preset for newly spawned topics (`"agy"` by default; built-ins: `"agy"`, `"pi"`, `"codex"`, `"claude"`).
- `harnesses`: per-harness overrides or custom aliases `Record<string, { bin?: string; args?: string[]; preset?: string }>` (legacy `agy` binary override is also still accepted).
- `hc` (default `"hc"`), `hcLmk` (default `"hc-lmk"`).
- `deliver`: `hc-lmk` delivery mode (`"always"` default, or `"idle"`).
- `idleCommand` (optional argv array) runs without a shell in `cwd` two seconds after bot-owned top-level sessions move from working to idle or done. Bursts coalesce. The bridge rechecks idle state, holds, monitors and children before running the command. New sessions receive `TG_BOT3_IDLE_COMMAND=1` so local completion hooks can skip duplicate work. Requires the event stream.
- `idleMs` (default `3600000`, 1h).
- `unbindIdleMs` (optional, disabled by default): when positive (e.g. `86400000` for 24h), automatically unbinds bot-owned conversations after that much inactivity (killing any reapable live terminal if still alive) so the next message starts a fresh session on the default harness and model while keeping topic names, Telegram history, and reply routing. Independent terminals are never unbound.

- **Isolation:** `lmk.owner` serves the owner's chat and all independent agents in the owner group. `lmk.local` serves all other `allowed.json` chats (e.g. family/groups) in a separate machine-local `letmeknow` group so non-owner traffic never reaches other devices.
- **`allowed.json`:** array of allowed user and chat IDs. Private chats of listed users are admitted; listed groups/channels are admitted only while a listed user is an admin. Unlisted senders are logged once per process as `telegram.access_request`.

Use a separate absolute `--home` in the local endpoint's `letmeknow` command. The bridge passes it to `hc-lmk --lmk-home` and uses a retained route per owned topic. A bare device address identifies each bridge. Only enroll the intended devices in each room. Replies use the complete `device/route` address.

## Agent wire contract

Agents send to the bridge's `letmeknow` session fingerprint using `lmk`:

- **Plain text:** sent as `sendMessage` with `parse_mode: "HTML"`, HTML-safely chunked at 4096 chars, retrying once as plain text on Telegram entity-parse errors. Silent on success.
- **File (`--attach /path/to/file`):** auto-selects `sendPhoto` (`.jpg/.png/.webp`), `sendVoice` (`.ogg/.oga/.opus`), `sendAudio`, `sendVideo`, or `sendDocument` (including `.json`), with `sendDocument` fallback. Text ≤ 1024 chars becomes the HTML caption. Silent on success.
- **Explicit Bot API call (`tg: { ... }`):** prefix message content with `tg: ` followed by a JSON object `{"method": "...", ...}`. Locked to the sender's bound `chat_id` (no cross-chat overrides); `message_thread_id` may target another topic or `null` within the bound chat without stealing that topic's reply binding. Use `"attach://file"` with `--attach` to upload a file in the same call (arbitrary host paths are never uploaded from JSON). Returns a correlated `{ request, result }` reply (and attached bytes for `getFile`).

## Lifecycle & host socket

- **Spawn / resume:** inbound messages (or `wake`) for an unbound or reaped conversation launch the conversation's harness via `hc-lmk --bg --json --no-parent --outlive-parent --no-notify --join <group> --attach "" --ready-file <f> [--session <saved_fp>] [--deliver <mode>] -- <harness argv...>`. Per-conversation prompt files persist at `<stateDir>/prompts/<conv>.md` (mode `0600`) so concurrent harness boot never races with `readyFile` cleanup. State persists in `lmk-state.jsonl` (mode `0600`), storing `{ harness, resumeId, fp }` and remaining backward-compatible with legacy `conversationId` (`agy`) and `sessionId` (`pi`) entries.
- **Local Codex topics** start with a fresh `codex` so Codex picks its own reasoning effort and subagent runtime. The bridge uses `codex resume` only for a saved conversation.
- **Codex names** follow the Telegram topic. Before the first message the bridge reads the fresh thread UUID from its terminal title, sends `/rename tg <topic-id>` with `hc keys` and waits for confirmation. This suppresses automatic title generation. Only an idle Codex terminal on turn zero receives keys, and only the numeric topic ID (or chat ID) varies. The bridge mirrors actual topic text and later edits through `thread/name/set` over `codex app-server --stdio`. The open terminal may show the numeric name until resumed. Unnamed and `/new` topics keep the numeric name. If initial naming fails, delivery continues in the same terminal and the bridge can recover its ID from the launch marker. Remote and independent terminals are unaffected.
- **Idle reap:** bot-owned `hc` terminals (labeled `owner=tg-bot3`) idle for `idleMs` with status `idle`/`done`, no `hold` label, no active monitors, and no live `hc` children are killed and removed (after best-effort `resumeId` discovery for `agy`/`codex`); the next message resumes the same harness, conversation `resumeId`, and `letmeknow` `--session <fp>`. Independently launched agents are never reaped.
- **Typing indicator:** the bridge follows `hc events --json` (with automatic reconnect and `hc ls --json` resync) and sends `sendChatAction("typing")` every 4.5s while a bound terminal is `live` and `working` — both for bot-owned terminals (`owned: true`) and for independently launched local `hc-lmk` terminals matched via `labels.lmk=<fp>`, including across catch-up latency, multi-phase wakeups, and bridge restarts. Remote peers without a matching local `hc` terminal emit no typing indicator.
- **Topic ↔ `hc` `where` mirroring:** managed forum topics persist their title on `forum_topic_created`, `forum_topic_edited`, and agent `editForumTopic`/`createForumTopic` calls and mirror it to `hc` label `where=tg:<topic>` at launch/resume and on rename. When an independent session opens a new owner topic, `createOwnerTopic` names it from the matching local `hc` terminal (`labels.where` → `labels.name` → `term.name`), falling back to the member's `letmeknow` `intro` (which `hc-lmk` mirrors from `where` on remote devices), then shortest unique fingerprint prefix.
- **`/new [harness]`:** kills any bot-owned terminal for that conversation and unbinds it. `/new` resets back to the default harness; `/new pi`, `/new codex`, `/new agy`, `/new claude` (or any configured custom harness) pins the next launch of that conversation to the requested harness (persisted across restarts).
- **`host.sock` (mode `0600`):** minimal local Unix socket for scheduled jobs (`~/jobs/tg_notify.py`) exposing `send` (logs to `timeline.jsonl`, wakes no session; replies route to the topic's current binding) and `wake` (wakes/resumes the topic's session).

## Checks

```sh
pnpm typecheck && pnpm test
```

### Delivery and recovery

A managed conversation can outlive a terminal address. After `/new`, a reply to an earlier managed message keeps its Telegram context and wakes only the replacement agent. In a shared owner chat only the configured owner can reset it. Independent agents retain their own reply destinations. When a deleted independent owner topic has to be replaced, the replacement receives all subsequent chunks and media for that response.

LMK 0.29.2 and later support full message content and structured pre-send rejections. The bridge still understands older 0.29 listeners. A missing parent can be retried without that reference. An unreadable send or launch result is reported as a failure because the action may already have completed.
