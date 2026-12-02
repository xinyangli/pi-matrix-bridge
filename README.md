# pi-matrix-bridge

Bridge [Matrix](https://matrix.org) into pi — talk to your pi coding agent from any Matrix client.

Remote users can interact with your pi coding agent via Element, FluffyChat, or any other Matrix app.

> Matrix-only fork of [tintinweb/pi-messenger-bridge](https://github.com/tintinweb/pi-messenger-bridge) (MIT). The original supports Telegram, WhatsApp, Slack, Discord, and Matrix; this fork keeps Matrix only.

## Features

- 💬 Matrix support (Element X, Element Web, FluffyChat, any homeserver)
- 🔐 Challenge-based authentication (6-digit codes)
- 🎛️ Interactive menu (`/matrix-bridge`) for setup and management
- 🔒 Single-instance guard — prevents duplicate bot polling with sub-agents
- 📊 Live status widget (toggleable)
- 💾 Persistent config (auth state, auto-connect, widget preference)
- 🔧 Tool call visibility for remote users
- 💭 Live streaming — thinking and the response stream into editable messages so you can steer/stop mid-turn
- ⏳ Rate-limit handling — backs off and retries on Matrix 429s so messages are never silently dropped
- 📝 Multi-turn conversation support
- 🔑 Secure permissions (chmod 600 for config files, 700 for directories)

## Setup

### 1. Install

```bash
pi install npm:pi-matrix-bridge
```

### 2. Configure Matrix

Works with any Matrix homeserver — Element X, Element Web, FluffyChat, etc. The bot auto-joins rooms it's invited to.

1. Register a bot account on your homeserver (or reuse an existing user)
2. Get a **dedicated** access token by logging in via the API (see below)
3. Note your homeserver URL (e.g. `https://matrix.org`)

> **Generate a fresh token — don't reuse an existing one.** Reusing the access
> token from a client you're already signed into (e.g. Element Web's
> **Settings → Help & About → Advanced**) shares that client's device and crypto
> store, which causes E2EE key conflicts and decryption failures. Instead, log in
> via the API to mint a brand-new device + token just for the bridge:
>
> ```bash
> curl -XPOST 'https://matrix.org/_matrix/client/v3/login' \
>   -H 'Content-Type: application/json' \
>   -d '{
>     "type": "m.login.password",
>     "identifier": { "type": "m.id.user", "user": "your_username" },
>     "password": "YOUR_ACCOUNT_PASSWORD",
>     "initial_device_display_name": "pi-matrix-bridge"
>   }'
> ```
>
> Replace `your_username`, the password, and the homeserver URL. The JSON
> response contains `access_token` (use it below) and a fresh `device_id`. To
> revoke it later, log that device out from your Matrix client.

```bash
/matrix-bridge configure matrix <homeserver-url> <access-token>
```

Or set via environment variables:
```bash
export PI_MATRIX_BRIDGE_HOMESERVER="https://matrix.org"
export PI_MATRIX_BRIDGE_ACCESS_TOKEN="syt_..."
```

E2EE is **on by default**. Verify the bot's device once from another Matrix client (Element, etc.) — until verified, encrypted rooms can't be decrypted in either direction.

Set `"encryption": false` in the `matrix` config to disable — useful for non-encrypted rooms only, or to bypass crypto-store/server desync (e.g. `M_UNKNOWN: One time key … already exists`). **Caveat:** with E2EE off, the homeserver sees plaintext, and the bot can't participate in encrypted rooms at all.

### 3. Connect

```bash
/matrix-bridge connect
```

### 4. Authenticate Users

When a user messages your bot for the first time, they'll receive a 6-digit challenge code.
The code is displayed in your pi terminal. Share it with the user (e.g., via DM).

The user enters the code in the bot chat to become a trusted user.

## Commands

| Command | Description |
|---|---|
| `/matrix-bridge` | Open interactive menu (configure, connect, widget, help) |
| `/matrix-bridge status` | Show connection and user status |
| `/matrix-bridge connect` | Connect to Matrix |
| `/matrix-bridge disconnect` | Disconnect from Matrix |
| `/matrix-bridge configure matrix <homeserver-url> <access-token>` | Set Matrix credentials via CLI |
| `/matrix-bridge widget` | Toggle status widget on/off |
| `/matrix-bridge toggletools` | Toggle tool call visibility in remote messages |
| `/matrix-bridge togglethinking` | Toggle live thinking (💭) visibility |
| `/matrix-bridge help` | Show command reference |

### Admin commands (in DM with the bot)

Trusted users can DM the bot directly to manage state. Reply with `/help` for the full list. Commands accept either a `/` or `!` prefix (e.g. `/help` or `!help`).

| Command | Description |
|---|---|
| `/help` | Show admin command reference |
| `/trusted` | List trusted users |
| `/revoke <userId>` | Revoke trust for a user |
| `/channels` | List enabled channels |
| `/enable <chatId> <all\|mentions\|trusted-only>` | Enable a channel |
| `/disable <chatId>` | Disable a channel |
| `/toggletools` | Toggle tool call visibility in replies |
| `/togglethinking` | Toggle live thinking (💭) visibility |
| `/session` | Show current session info (model, context usage, status) |
| `/shutdown` | Stop pi — under systemd this restarts into a fresh session ([see below](#headless-always-on-systemd)) |

Any authorized user (not just admins) can also send:

| Message | Description |
|---|---|
| `stop` | Interrupt the current turn. Also accepts `/stop` or `!stop`. |

## Live streaming

Both the model's **thinking** (💭) and its **response** stream into messages that are edited in place (token-by-token, throttled) as they're generated — so you can read where a turn is heading and `stop` (or steer) before it commits to a wrong action. Each **tool call** (🔧) appears the moment it starts running (handy for tools that take a few seconds), and its **output** (↳, truncated) is appended when it finishes. The typing indicator stays active alongside them.

Thinking is **on by default** — toggle with `/togglethinking` (DM admin) or `/matrix-bridge togglethinking`, or set `"hideThinking": true` in the config. (The response always streams.)

## Rate-limit handling

Matrix homeservers return `429 Too Many Requests` (with a `retry_after_ms` hint) when you send too fast — and live streaming, which edits messages many times per turn, makes bursts common. Rather than letting a rate-limited message silently vanish, the bridge routes every outbound send and edit through a single serialized queue:

- On a 429 it pauses all sends, waits the server-requested `retry_after`, then retries the same message — so nothing is dropped, and ordering is preserved.
- The first message delivered after a backoff carries a small note (`⏳ *(delayed — rate limited)*`) so you know a delay occurred.
- Typing indicators are suppressed while rate-limited (they'd only add load), and rapid in-place edits to the same message are coalesced so a backoff doesn't flush a run of stale intermediate edits.

This is automatic — there's nothing to configure.

## Configuration

Config is stored at `~/.pi/matrix-bridge.json` with secure permissions (chmod 600).

Example config:
```json
{
  "matrix": { "homeserverUrl": "https://matrix.org", "accessToken": "syt_...", "encryption": true },
  "auth": {
    "trustedUsers": ["matrix:@alice:matrix.org"]
  },
  "showWidget": true
}
```

## Environment Variables

Environment variables override file config:

- `PI_MATRIX_BRIDGE_AUTO_CONNECT` — connect on startup. **Defaults to off** — set to `1` to activate the bridge. Left unset, the plugin stays dormant (no connection) and you can connect manually with `/matrix-bridge connect`. See [Headless / always-on](#headless-always-on-systemd).
- `PI_MATRIX_BRIDGE_HOMESERVER` — Matrix homeserver URL (e.g. `https://matrix.org`)
- `PI_MATRIX_BRIDGE_ACCESS_TOKEN` — Matrix access token

## Security

- Config file: `~/.pi/matrix-bridge.json` (chmod 600 - owner read/write only)
- Config directory: `~/.pi/` (chmod 700 - owner only)
- Environment variables take precedence over config file
- Challenge-based authentication for all new users
- Transport-namespaced user IDs prevent impersonation

## Troubleshooting

**`⚠️ Matrix setup error: M_UNKNOWN: One time key signed_curve25519:… already exists`**

The bot's crypto store has drifted out of sync with the homeserver (the device's one-time keys no longer match).

1. Stop `pi`
2. Delete your old pi matrix crypto storage `rm ~/.pi/matrix-bridge-crypto ~/.pi/matrix-bridge-store.json -r`
3. Mint a **fresh access token / device** and reconfigure with it:

```bash
curl -XPOST 'https://matrix.org/_matrix/client/v3/login' \
  -H 'Content-Type: application/json' \
  -d '{
    "type": "m.login.password",
    "identifier": { "type": "m.id.user", "user": "your_username" },
    "password": "YOUR_ACCOUNT_PASSWORD",
    "initial_device_display_name": "pi-matrix-bridge"
  }'
```

Then set the new `access_token` (via `/matrix-bridge configure matrix <homeserver> <token>` or `PI_MATRIX_BRIDGE_ACCESS_TOKEN`) and reconnect. Deleting the stale crypto store (`~/.pi/matrix-bridge-crypto`) before reconnecting also clears it — the bot's device will then need re-verifying. Alternatively, set `"encryption": false` in the `matrix` config to bypass E2EE entirely (the homeserver then sees plaintext).

## Architecture

Uses pi's native `sendUserMessage()` and `turn_end` events for two-way communication.
No tool-loop hacks needed — this is the pi-native way.

Single-instance connection guard prevents duplicate polling when sub-agents spawn
(global flag + PID lock file at `~/.pi/matrix-bridge.lock`).

## Headless / always-on (systemd)

Run pi as a dedicated, always-on Matrix endpoint you can talk to from your phone — including starting a fresh conversation remotely.

### Activation

The plugin **does not connect on startup unless `PI_MATRIX_BRIDGE_AUTO_CONNECT=1`**. This lets a dedicated headless instance own the bot (it sets the env var) while a desktop pi with the same plugin installed stays dormant — no connection, no status widget, no notices. The desktop can still connect on demand with `/matrix-bridge connect`.

### Install the service

The bundled installer writes a `systemd --user` unit, enables lingering (so it runs without an active login), and starts it:

```bash
./scripts/install-systemd.sh
```

Options: `--name` (unit name, default `pi-matrix-bridge`), `--workdir` (the agent's working directory — **required**; prompted if omitted), `--pi` (path to the `pi` binary), and `--uninstall`. If `PI_MATRIX_BRIDGE_HOMESERVER` / `PI_MATRIX_BRIDGE_ACCESS_TOKEN` are exported in your shell, they're baked into the unit; otherwise pi reads `~/.pi/matrix-bridge.json`.

The generated unit sets `PI_MATRIX_BRIDGE_AUTO_CONNECT=1`, `Restart=always`, and `RestartSec=2`. Manage it with:

```bash
systemctl --user status pi-matrix-bridge
journalctl --user -u pi-matrix-bridge -f
```

### `/shutdown` = fresh session

pi runs headless in "print" mode, but the bridge's open sockets keep the process alive as a daemon. The `/shutdown` admin command stops that process; with `Restart=always`, systemd relaunches pi, and since there's no `--continue`/`--resume`, it comes back in a **brand-new session**. The restart *is* the new session — no PTY, no tmux, no hacks.

> **Note:** `/shutdown` resets the conversation for everyone and causes a few seconds of downtime. That's fine for a single-user mobile bridge. Without a supervisor, `/shutdown` simply stops pi — exactly what the name says.

## Development

```bash
npm install
npm run build        # compile TypeScript
npm run typecheck    # type-check without emitting
npm run test         # run tests
npm run lint         # biome lint
npm run lint:fix     # biome lint with auto-fix
```

## Local changes

This tree tracks [rolznz/pi-matrix-bridge](https://github.com/rolznz/pi-matrix-bridge)
and diverges from it on purpose. The fork is not a packaging-only branch: Matrix
transport behaviour, host integration, and the operator workflow all get modified as
needed. Every divergence is listed below with its rationale, so `git diff` against
upstream always has a written answer.

The current entries:

### Message delivery (`src/index.ts`)

A Matrix message that arrives mid-turn steers into the running turn
(`deliverAs: "steer"`): the agent sees the reply at its next safe point instead of
finishing the turn first. The previous default (`followUp`) parked every message
until the turn yielded, which read as a silent hang. Explicit after-yield delivery
is still available as `!queue <message>`; the host holds it until the current turn
ends and the bridge acknowledges it with 📥. Idle messages start a turn normally.

### Markdown rendering (`src/transports/matrix-utils.ts`)

The stock `formatForMatrix` was a twenty-line regex chain: no HTML escaping, so model
output could inject raw markup; no headings, lists, tables, or blockquotes; an
unconditional `\n` to `<br>`; and a bold pattern that collapses on nesting. It is
replaced by a [markdown-it](https://github.com/markdown-it/markdown-it) backed
renderer, pinned at 15.0.3:

- CommonMark plus GFM tables and `~~strikethrough~~`, with `breaks: true` (Matrix
  collapses softbreaks, so single newlines have to stay line breaks).
- `html: false`, so all non-markup text is escaped before it reaches the event.
- Output restricted to the `org.matrix.custom.html` allowlist: `s` renders as `del`,
  images degrade to their alt text, links keep only a sanitized `href`, and
  `javascript:` / `vbscript:` / `data:` / `file:` schemes are dropped while the link
  label survives.
- Every outbound message takes this path, including streamed 💭 thinking and 🔧
  tool blocks. Tool output is additionally wrapped in a fenced `text` code block
  (`src/formatting.ts`), because it is arbitrary program text: a `---`, `#`, or
  `**` in a compiler error must be escaped, not parsed as markdown. The fence grows
  past any backtick run in the payload so it cannot be closed early.
- `body` stays the original markdown for clients without HTML support;
  `formattedBody` is omitted when there is nothing to format.

### Host command passthrough (`src/host-commands.ts`)

A Matrix message that starts with a known `!command` runs a session action through the
omp extension API. The set is fixed, because that is all an extension can call:

| Input | Result |
|---|---|
| `!compact [instructions]` | `ctx.compact(...)`; reply reports completion or the host error |
| `!model <provider/model or role>` | `ctx.models.resolve()` then `pi.setModel()`; bare form reports the live model |
| `!thinking <level>` | `pi.setThinkingLevel()`; replies with the level read back after clamping |

Everything else is an ordinary chat message: unknown `!text` and all `/text`,
including built-ins like `/clear`. omp 18.13.1 pins `expandPromptTemplates: false`
inside `sendUserMessage` and only dispatches its built-in registry from the TUI/RPC
input layer, so there is no command to forward anyway.

`!` is also the bridge's alternate admin prefix, so `!help` stays an admin command:
`challenge-auth` consumes it before `onMessage` runs.

`src/index.ts` calls the dispatcher before the normal `sendUserMessage` forwarding,
using a narrow view of the host context. The published `@earendil-works/pi-*`
typings can lag the runtime host, so the members the bridge calls (`ctx.models`,
instruction text for `compact`) are declared in one place instead of scattering
casts.

### Thread-scoped routing (`src/routing.ts`)

The stock bridge forwards every authorized room/DM message to the one host
session. That is replaced with default-deny thread routing:

- A Matrix thread (room id + root event id) is the unit of binding. Main-timeline
  messages are never forwarded, and neither is any message in an unbound thread.
  Ignored input costs no turn; a room gets at most one quiet hint per process.
- The mapping is **one-to-one**: a pi session id owns at most one thread.
  `/bind <session-id> [comment]` binds the current thread to that session; only
  that session's process binds and replies, which is how you choose among
  several running sessions. Anything after the id is treated as a comment and
  ignored. Binding a new thread moves that session's existing binding,
  so later messages and replies follow the new thread; the old thread stops
  reaching the session. `/bind`, `/unbind`, `/list`, and `/stop` are bridge
  commands, parsed before forwarding and never sent to the agent. `/help` lists
  them.
- Host commands (`!compact`, `!model`, `!thinking`) also run only when the
  message is inside a bound thread; their replies land in that thread.
- Replies, streamed 💭 thinking, streamed response edits, tool blocks and command
  acknowledgements are sent with `m.relates_to: { rel_type: "m.thread",
  event_id: <root>, is_falling_back: true }`, so they stay in the bound thread.
  Streamed edits are `m.replace` events targeting the already-threaded message
  (MSC2676: an edit does not repeat the thread relation). A stream is pinned to
  the message/thread it first used, so internal turns and a `/bind` redirect
  cannot make later edits target a different thread; a mid-turn redirect
  finalizes the old streamed message where it already lives.
- Bindings persist in `~/.pi/matrix-bridge-bindings.json` (override with
  `PI_MATRIX_BRIDGE_BINDINGS` or `bindingsPath`) as one row per session id. Writes
  are atomic and merge other sessions from disk. A **resumed/restarted** session
  that keeps its pi session id reloads its thread automatically and needs no
  `/bind`; bind once, then restart freely. A genuinely new session id never
  inherits an old session's binding.
- `/list` reports every live bridge session, including sessions with no thread
  binding. Each loaded extension registers its session id and PID in
  `~/.pi/matrix-bridge-sessions/` (override the directory with
  `PI_MATRIX_BRIDGE_SESSIONS_DIR`); entries from dead processes are removed when
  the directory is read. Bound threads whose owner is gone stay visible as
  `not running` instead of disappearing.
- If the owning session is no longer running, `/bind` takes the thread over (this
  is how a new session adopts an old thread) and `/unbind` can release it.
- A redacted thread root keeps its event id. The binding is not dropped; `/list`
  marks it `(root redacted)`.

**What "session" means.** The extension API exposes only the host session it runs
inside (`ctx.sessionManager`, `pi.sendUserMessage`); there is no host API for
routing into another pi/omp session. The bridge therefore uses
`ctx.sessionManager.getSessionId()` verbatim: one bridge instance per omp process,
one session id per binding. Every instance receives the same Matrix events, then
ignores threads owned by another id; only the owner serves them. This supports
multiple processes/sessions across threads and resumed sessions, but not multiple
sessions inside one process, and not transparent failover — if the owning process
is down its thread waits until that session resumes, or until a new session takes
it over with `/bind`. The connection lock is keyed by session id
(`~/.pi/matrix-bridge-<id>.lock`), so separate sessions can connect at the same
time. Global commands issued outside a bound thread (`/list`, `/help`) are elected
across processes with an exclusive claim file, so only one instance answers.
Instances sharing one bot account also share Matrix device storage — give each a
distinct access token/device if your homeserver or E2EE setup is sensitive to
concurrent syncs.

Tests live in `tests/routing.test.ts` (pure logic, no SDK or network):

```bash
npx vitest run tests/routing.test.ts
```

### Nix packaging (`default.nix`)

`omp install npm:pi-matrix-bridge` cannot complete on NixOS: the transitive
`@matrix-org/matrix-sdk-crypto-nodejs` delivers its native module through a postinstall
download that omp's bun installer never runs, so validation fails. `default.nix`
compiles that module from source and, in the same derivation, builds the extension
from this repo's `src/` with `tsc`. The `@earendil-works/pi-*` peers are installed
only so `tsc` can resolve host types, then stripped from the shipped tree, where the
omp host provides them at runtime.

```bash
nix-build default.nix                     # produces ./result
```

`dist/` is a build artifact (`npm run build`); it is never edited by hand and is not
committed.

### Verification for any local change

Both entry points must stay green before pushing:

```bash
npm test                                  # vitest suite
npm run build                             # tsc -> dist/
nix-build default.nix                     # full derivation
```

Neither touches a running bridge; a restart picks up the new tree.

## Credits

Forked from [tintinweb/pi-messenger-bridge](https://github.com/tintinweb/pi-messenger-bridge) by tintinweb and contributors (MIT). This fork strips it down to Matrix only.

## License

MIT — see [LICENSE](LICENSE).
