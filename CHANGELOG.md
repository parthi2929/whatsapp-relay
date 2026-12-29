# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added

- Relay-wide outbound pacing for multi-message sends, using cryptographically random 4.00-14.00-second intervals at two-decimal precision and at least 4.00 seconds of separation between consecutive planned intervals.
- Atomic, validated WhatsApp credential storage with last-known-good recovery and disposable corruption tests.
- A hidden Windows logon service runbook, installer, and verification script for the `personal`, `business-cbe`, and `business-irl` accounts.
- Controller outbox command `send_media` (22nd Nov 2026): sends a local MP4 file, as a looping WhatsApp GIF (`gifPlayback`, the default) or as a video, with an optional caption. Payload: `accountId`, `chatId`, `filePath`, `gifPlayback`, `caption`.
- Server-acknowledged sends (`send-message.mjs`): text, voice-note and media sends wait for the WhatsApp server ack and stop when WhatsApp restricts linked-device sending. Synced from the installed plugin copy of 18th Jul 2026.

### Fixed

- MCP sends, history sync and receipt refresh no longer open their own WhatsApp connection. They stop with "WhatsApp relay is off. Start it first." when the relay manager is off. Several processes that share one set of key files can make messages unreadable. History sync is unavailable while the manager runs.
- Preserve earlier receipts across repeat sends. Start the duplicate window at confirmation and allow 15 seconds for refresh, including connection time.
- Save delivery and read receipts for as long as an account is connected, including receipts that arrive after a reconnect. `whatsapp_send_status` accepts `refresh` to connect and collect them. Receipts stay for 7 days.
- Match server acknowledgements by message ID after pacing and upload. Save MCP text receipts for status checks and suppress duplicate direct and queued sends.

- `sendMessageWithAck` no longer crashes the daemon when the ack timer fires before the caller awaits the promise (slow media upload). The rejection is marked as handled and still reaches the caller.

- Shared runtime sends now inherit pacing automatically, including MCP, controller, split-message, and local runtime batch paths.
- QR authentication helpers now wait for queued credential writes and stop the socket cleanly before exit.
- The controller now claims sole ownership before it opens account sockets and reconnects sessions that WhatsApp briefly reports as replaced after a Windows restart.

## [0.5.0] - 2026-06-06

### Added

- Alias-aware WhatsApp chat resolution for phone numbers, phone JIDs, and LID JIDs so reads, history sync, and sends choose the active mapped chat.
- A `whatsapp_resolve_chat` MCP tool that reports resolved aliases, candidate chats, and per-chat message counts.

### Changed

- Cached message reads now merge messages across resolved phone/LID chat aliases before returning recent chat history.

## [0.4.4] - 2026-06-06

### Added

- Multi-account WhatsApp runtime support with tagged accounts such as `@personal`, `@sales`, and `@support`.
- A local account registry that migrates existing single-account auth and cache data into the default `@personal` account without deleting the legacy files.
- Account-aware MCP tools for listing accounts, adding account tags, authenticating a specific account, reading account-specific chat caches, and sending through a selected account.
- The controller daemon now acts as a single relay manager, keeping enabled WhatsApp accounts open while still allowing only the configured controller number to control Codex.
- WhatsApp-side account commands for the allowed controller chat: `/accounts`, `/account add <tag> [label]`, and `/account auth <tag>`.
- CLI account selection with `npm run whatsapp:auth -- --account <tag>` and `npm run whatsapp:status -- --account <tag>`.

### Changed

- `npm run check` and `npm test` now use cross-platform file discovery so the release workflow works from Windows shells.
- Runtime state ignores now cover the new account registry and per-account auth/cache directories.

## [0.4.3] - 2026-03-30

### Fixed

- `/voice on` and `/voice off` can now be changed while a Codex run is still active, and in-flight replies honor the updated voice mode instead of the stale run-start setting.

## [0.4.2] - 2026-03-29

### Added

- Multi-project WhatsApp controller support, including sticky per-project sessions, `/projects`, `/project`, `/in`, and `/btw` flows inside one chat.
- New project and session helpers for multi-project work, including project-aware session browsing and switching.
- Global controller ownership locking so one checkout cannot silently steal the live WhatsApp session from another.

### Changed

- Project switching now lets Codex resolve natural project hints against the configured projects instead of relying only on exact aliases.
- Voice replies can now send a text companion when the answer includes actionable artifacts like links, slash commands, or confirmation codes.
- High-impact voice prompts now ask for text confirmation more precisely, avoiding benign prompts while still blocking risky repo actions from voice.
- Danger full access confirmations are shorter and easier to confirm from WhatsApp.
- README and bridge help text now document the multi-project controller flows.

### Fixed

- Legacy single-project state is now fully migrated into per-project buckets so thread and error state do not leak across projects.
- Background completions now clearly tell you when a result came from another project while you were already focused elsewhere.
- Approval replies now preserve multi-word project targets instead of collapsing them to the last token.
- Controller summaries and MCP status output now report the active project's thread instead of a stale chat-level thread id.

## [0.4.1] - 2026-03-28

### Changed

- Controller bridge restarts now reuse persisted local TTS defaults from `controller-config.json`, so outbound voice replies can stay on Chatterbox across daemon restarts.
- Chatterbox is now the default outbound TTS integration for WhatsApp voice replies, with Turbo for English and Chatterbox Multilingual for supported non-English languages.
- The non-English override can still force macOS `say` as a fallback when operators do not want multilingual Chatterbox.
- Voice-reply language tags are now stripped more robustly so hidden metadata does not leak into visible replies or local TTS.
- The local smoke-test command now accepts an explicit `--language-id` override for multilingual routing checks.
- Chatterbox install verification now checks the multilingual import path, and persisted boolean-like relay settings are normalized more safely when loaded from disk.

## [0.4.0] - 2026-03-28

### Added

- Optional local outbound TTS provider support for `ResembleAI/chatterbox-turbo`.
- Local Chatterbox installer and smoke-test commands for operator setup.
- Shortcut commands for WhatsApp bridge control, including `/n`, `/st`, `/ls`, `/p`, `/a`, `/d`, `/q`, `/x`, and `/h`.
- Numbered session switching so recent thread lists can be resumed with `/1`, `/2`, or `/session <number>`.

### Changed

- Bridge status now reports the active outbound voice-reply provider.
- README and skill docs now cover outbound voice replies and Chatterbox Turbo setup.
- WhatsApp bridge help, status, MCP startup output, and docs now advertise the shorter command forms.
- Permission switching now accepts `ro`, `ww`, and `dfa` alongside the full permission names.

## [0.3.0] - 2026-03-28

### Added

- Voice-note control for WhatsApp bridge chats with local Parakeet v3 transcription.
- Local audio download and transcription pipeline using Baileys media download, `ffmpeg`, and `uvx --from parakeet-mlx`.

### Changed

- WhatsApp bridge help and session handling now accept voice notes alongside text prompts.
- Short low-confidence voice-note transcripts now ask for a retry instead of sending a likely-garbled prompt to Codex.
- Spoken `cancelar` now cancels a pending approval from a voice-controlled chat.

### Fixed

- Transcriber timeout cleanup now force-kills the child process only when it is still actually running.

## [0.2.0] - 2026-03-28

### Added

- Per-chat bridge permission levels for `read-only`, `workspace-write`, and `danger-full-access`.
- WhatsApp approval handling for guarded command and file-change actions while running in `workspace-write`.
- WhatsApp session browsing and switching with `/sessions` and `/connect <thread-id-prefix>`.

### Changed

- The controller bridge now defaults to `workspace-write` with explicit approval prompts instead of forcing non-interactive workspace writes.

### Security

- Ignore rotated auth directories under `plugins/whatsapp-relay/data/auth*` so leaked local WhatsApp credentials do not get staged accidentally.

## [0.1.0] - 2026-03-27

### Added

- Initial prerelease of `WhatsApp Relay`.
- Terminal QR authentication flow for linking a local WhatsApp account.
- MCP tools for auth status, listing chats, reading messages, sending messages, and syncing history.
- Bidirectional WhatsApp-to-Codex control bridge for allowed phone numbers.
- Native Codex `app-server` transport for phone-controlled Codex sessions.
