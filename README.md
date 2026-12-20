# tg-bot3

A Telegram bot for local coding agents. Each chat/topic gets one interactive `hc` terminal, started on demand. The bot sends Telegram updates with `hc send`; the agent replies with `"$TG"` over a private Unix socket. You can attach to a terminal with `hc attach <address>`. Restarting the bot doesn't stop it.

There is no relay, device enrollment or sidecar. Independently launched terminals cannot open Telegram topics or receive replies through this bot.

## Setup

Use Node.js 24+, `hc` (herdr-core, tested with 0.1.23), and the interactive harnesses you want. Install dependencies with `pnpm install --frozen-lockfile`. Create a private state directory, e.g. `mkdir -m 700 ~/tg-bot`, containing:

`config.json` (mode `0600`):

```json
{
  "token": "<BOT_TOKEN>",
  "cwd": "~",
  "harness": "pi",
  "owner": { "chat": 123456789, "user": 123456789 }
}
```

`allowed.json` (numeric user and chat IDs):

```json
[123456789]
```

Start with `node src/main.ts ~/tg-bot`. For systemd, install [the user unit](deploy/tg-bot3@.service) in `~/.config/systemd/user/`, then `systemctl --user daemon-reload && systemctl --user enable --now tg-bot3@tg-bot`. Keep the same `HC_SESSION` across restarts and use it when attaching, too.

**Trust boundary:** allow only people you trust with this account. The harnesses have local file and shell access; some presets bypass approval prompts. Topic bindings prevent accidental cross-chat delivery, not access by malicious code running as the same OS user. Protect the whole state directory, including `host.sock`, prompts, attachments and history.

- Private chats require an allowed user. Groups/channels must be listed and have an allowed admin. Allowed users can wake a group topic by mentioning or replying to the bot. Further messages in an active conversation keep their Telegram context. Access requests are logged once per process.
- Optional `owner` limits commands and input in that chat to the specified allowed user. Set `ownerOnly: true` to restrict all agent conversations to that chat.
- Optional `hc` overrides the executable. `harness` defaults to `agy`. Built-ins: `agy`, `pi`, `codex`, `claude`. Use `harnesses` for overrides or aliases, e.g. `{"fast":{"preset":"pi","args":["--thinking","low"]}}`. Custom programs without a preset need `bin` and receive `TG_PROMPT_FILE`. Programs should report OSC 7501 status for readiness, typing and idle detection.
- Optional `AGENTS.md` in the state directory supplies additional instructions. The bot injects the reply command and topic details at launch, including on resume.

## Conversation lifecycle

- `/new` resets only the current conversation. `/new pi`, `/new codex`, etc. select a harness for the next message. Replies to old messages go to the current topic agent, not the retired one. Topic titles and Telegram history survive resets.
- The bot checks the saved terminal address, top-level status and `owner=tg-bot3`, `bot`, `conv` and `run` labels before using a terminal. It never forces input past a blocked dialog. Use `hc ls --label owner=tg-bot3` to find its terminals.
- `idleMs` defaults to one hour. The bot reaps idle/done terminals unless held (`hold` label), monitored or parenting live terminals. It retains the harness and resume ID, with best-effort discovery for AGY and Codex. Optional `unbindIdleMs` also forgets the session after inactivity, e.g. `86400000` for a day. Busy agents are spared. By default bindings do not expire.
- `hc events` drives typing while working, with a fresh snapshot on reconnect. Optional `idleCommand` (argv array) runs in `cwd` after a settled working-to-idle/done transition. Completions coalesce; the bot rechecks holds, monitors and children. These agents receive `TG_BOT3_IDLE_COMMAND=1`.
- Topic titles mirror to the `where=tg:…` label. A fresh local Codex starts without `resume`. Its initial numeric `/rename` uses keys only on an idle turn-zero terminal. Subsequent topic names go through `thread/name/set`, never typed into the terminal.
- `timeline.jsonl` contains Telegram history. `sessions.json` is an atomic, private snapshot of current bindings, topic names and queued inputs. Input waiting for startup survives a restart. The bot consumes it just before dispatch: after an interrupted or ambiguous send, check the terminal before resending. No exactly-once guarantee.

## Agent interface

Incoming messages are `[Telegram] ` followed by a JSON update or scheduled wake. `attachments[].path` points to local downloads. Oversize inputs reference their original timeline sequence. Plain assistant output stays in the terminal. From the agent's shell:

```sh
"$TG" '<b>Done</b>'
printf '%s' 'Here is the report' | "$TG" --attach ./report.pdf -
"$TG" --reply-to 42 'Reply to Telegram message 42'
"$TG" 'tg: {"method":"editForumTopic","name":"Trip"}'
"$TG" --attach chart.png 'tg: {"method":"sendPhoto","photo":"attach://file"}'
```

Ordinary sends are silent, split long HTML safely and fall back to plain text on entity errors. File type selects photo, voice, audio, video or document, with document fallback. Short text becomes the caption. `tg: ` calls print the Bot API result; `getFile` also returns `local_path`. Only explicit attachments upload files. A request may choose a different `message_thread_id` or `null` in the same chat without changing the reply binding.

Trusted local jobs can still use `host.sock` (mode `0600`): one newline-terminated JSON request, then read `{ok,result}` or `{ok:false,error}` to EOF. `send` calls the Bot API and logs the result without waking an agent; `wake` queues a message for the topic.

```json
{"caller":{"chat_id":123456789,"message_thread_id":42},"tool":"send","params":{"method":"sendMessage","text":"Hello"}}
{"caller":{"chat_id":123456789,"message_thread_id":42},"tool":"wake","params":{"message":"Check the report"}}
```

## Upgrading from the LMK bridge

Let active tasks finish, stop the old bot and back up its state. Move `lmk.owner.chat` and `lmk.owner.user` to `owner`; if there was no `lmk.local`, also set `ownerOnly: true`. Remove `lmk`, `hcLmk`, `deliver` and old reply instructions from `AGENTS.md`. Old config access settings are recognized during transition. No LMK binaries are needed.

On first start, if `sessions.json` is absent, the bot reads `lmk-state.jsonl` once, preserving managed resume IDs, harness choices, topic names and queued messages. The old journal is not modified. Old managed terminals cannot use the new reply command: the bot replaces them when safe, without duplicating busy sessions. Independent routes and message mappings are not imported.

## Checks

```sh
pnpm typecheck && pnpm test
TG_BOT3_SMOKE=1 node --test test/smoke.test.ts   # isolated real hc, mocked Telegram
```
