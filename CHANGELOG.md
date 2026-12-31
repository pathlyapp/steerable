# Changelog

All notable changes to the Steerable framework (lockstep across TypeScript, Python, CLI, UI, and desktop host packages) are documented in this file.

## [Unreleased]

## [0.14.49](https://github.com/pathlyapp/steerable/compare/v0.14.48...v0.14.49) - 2026-12-31

### Changed

- **engine:** Updated to Keel 1.0.28 sidecar artifacts.

## [0.14.48](https://github.com/pathlyapp/steerable/compare/v0.14.47...v0.14.48) - 2026-12-30

### Changed
- **engine:** Sidecar artifacts now use Keel 1.0.27.

### Fixed
- **shell:** Pending approval and `ask_user` prompts are now dismissed when a chat turn ends, preventing stale prompts from lingering in the UI.

## [0.14.47](https://github.com/pathlyapp/steerable/compare/v0.14.46...v0.14.47) - 2026-12-29

### Added
- **sidecar:** Anchor the wall-clock budget to real elapsed time and guard against premature surrender on long-horizon tasks (e.g. 8h TB 4.1 runs), preventing models from hallucinating budget exhaustion.

### Changed
- **engine:** Adopt Keel 1.0.26 sidecar artifacts.

### Fixed

- **sidecar:** List models from the configured gateway instead of returning an empty catalog.
- **sidecar:** Inject the skill catalog as a user message so templates that require one leading system message accept the chat request.
- **shell:** Keep Memory v2 consolidation and session-archive SQL inside the StorageDriver boundary.

## [0.14.46](https://github.com/pathlyapp/steerable/compare/v0.14.45...v0.14.46) - 2026-12-29

### Added

- **engine:** Adopt Keel 1.0.25 sidecar artifacts.

### Fixed

- **sidecar:** Ignore an `SSLKEYLOGFILE` the Python sidecar cannot open instead of failing every model request with `PermissionError`.

## [0.14.45](https://github.com/pathlyapp/steerable/compare/v0.14.44...v0.14.45) - 2026-12-29

### Added

- **engine:** Adopt Keel 1.0.24 sidecar artifacts.
- **memory:** Implement Phase 32 Memory v2 (R1-R6).

### Fixed

- **shell,runtime:** Declare tool presentation cards for Memory v2 and session query tools.
- **sidecar:** Intercept dangling-intent narration without tool calls.
- **sidecar:** Align length-truncated empty_round recovery with Claude Code.
- **sidecar:** Stop named_entrypoint_clean from misclassifying inputs and given scripts.

## [0.14.44](https://github.com/pathlyapp/steerable/compare/v0.14.43...v0.14.44) - 2026-12-28

### Added

- **engine:** Adopt Keel 1.0.23 sidecar artifacts.
- **shell,runtime,cli:** Switch default sidecar engine and runtime bundles to native Rust.

### Fixed

- **runtime,sidecar:** Merge streamed reasoning_details deltas and add configurable bash timeout.

## [0.14.43](https://github.com/pathlyapp/steerable/compare/v0.14.42...v0.14.43) - 2026-12-26

### Fixed

- **cli,release:** Keep @opentui/core in dependencies for Node 22 TypeScript builds.

## [0.14.42](https://github.com/pathlyapp/steerable/compare/v0.14.41...v0.14.42) - 2026-12-26

### Fixed

- **shell:** Resolve native sidecar binary via bundled runtime and PATH.

## [0.14.41](https://github.com/pathlyapp/steerable/compare/v0.14.40...v0.14.41) - 2026-12-26

### Added

- **engine:** Adopt Keel 1.0.22 sidecar artifacts.
- **cli:** Lower minimum Node floor to 22.19.0 LTS with plain TUI fallback.
- **shell:** Add STEERABLE_SIDECAR_ENGINE python/rust toggle in SidecarSupervisor.

## [0.14.40](https://github.com/pathlyapp/steerable/compare/v0.14.39...v0.14.40) - 2026-12-25

### Added

- **engine:** Adopt Keel 1.0.21 sidecar artifacts.
- **evals:** Add Terminal-Bench 4.1 suite and fail all-crashed jobs.

### Changed

- **shell-web:** Extract AgentPage hooks, hydration helpers, and banner stack.
- **shell:** Decompose local-backend router into domain route modules.
- **sidecar:** Decompose delivery and sidecar monoliths into domain modules.
- **zh:** Switch community QR entry to Steerable WeChat Official Account.

### Fixed

- **sidecar:** Cap agent-client-protocol below 1.0.

## [0.14.39](https://github.com/pathlyapp/steerable/compare/v0.14.38...v0.14.39) - 2026-12-24

### Fixed

- The Windows shell now passes private storage paths and the active outbound proxy to the Keel 1.0.20 spawn helper. Local file and shell tools also protect the OAuth vault. Security settings report partial network enforcement on Windows.

## [0.14.38](https://github.com/pathlyapp/steerable/compare/v0.14.37...v0.14.38) - 2026-12-24

### Changed

- Lockstep package and runtime alignment for `0.14.38`.

## [0.14.37](https://github.com/pathlyapp/steerable/compare/v0.14.36...v0.14.37) - 2026-12-23

### Added

- **shell,cli,runtime:** Add lifecycle hooks, cron scheduler, MCP OAuth/resources/prompts, and sibling approval drainage.

### Fixed

- **shell:** Collapse continued failure cards live and match copy to failure state.

## [0.14.36](https://github.com/pathlyapp/steerable/compare/v0.14.35...v0.14.36) - 2026-12-23

### Added

- **shell,pack-sdk:** Decouple missing-key onboarding from home footer prompts.

## [0.14.35](https://github.com/pathlyapp/steerable/compare/v0.14.34...v0.14.35) - 2026-12-23

### Added

- **runtime,shell:** Add bounded empty-turn recovery, manual retry safety, and failure diagnostics UI.

## [0.14.34](https://github.com/pathlyapp/steerable/compare/v0.14.33...v0.14.34) - 2026-12-22

### Added

- **runtime,shell:** Add vision/embedding/audio capability slot editors and verified skill bundle UI.

### Fixed

- **shell:** Use a light-lettered Steerable wordmark in dark mode.
- **runtime,shell,ui:** Sync Python tool presenters, harden URL/fence parsing for CodeQL, and wait for Storybook story mount.
- **shell:** Declare presenters for new host tools and refresh unknown capability fixture.

## [0.14.33](https://github.com/pathlyapp/steerable/compare/v0.14.32...v0.14.33) - 2026-12-22

### Added

- **runtime,shell,protocol:** Close multi-agent P2P/worktree flow, add audio/embedding capabilities, skill signing, and 1.0.0 protocol freeze.
- **shell,cli:** Add host LSP tools, post-write diagnostics, and vision capability slot.
- **evals,runtime:** Track cumulative cache hit rates in run attribution.

### Fixed

- **evals:** Heal stale cached trial venvs and replace 403 TUNA uv mirror.

## [0.14.32](https://github.com/pathlyapp/steerable/compare/v0.14.31...v0.14.32) - 2026-12-17

### Added

- **release:** Sync Chinese Steerable release notes to Watcha.

### Fixed

- **cli:** Start sidecar during interactive login and preserve custom gateway settings.

## [0.14.31](https://github.com/pathlyapp/steerable/compare/v0.14.30...v0.14.31) - 2026-12-17

### Added

- **runtime:** Forward OpenCode session identifiers.
- **docs:** Add Chinese mobile QR funnel and Feishu lead worker.

### Changed

- Update homepage product marks and links.

### Fixed

- **runtime:** Expose model catalog status and reload through the TypeScript runtime.
- **runtime:** Declare the Python `generate_image` tool presentation, matching the desktop host.
- **shell:** Allow the platform-specific window builder mutability during Linux release checks.

## [0.14.30](https://github.com/pathlyapp/steerable/compare/v0.14.29...v0.14.30) - 2026-12-10

### Added

- **shell:** Add desktop window chrome and a separate sidebar lockup.

## [0.14.29](https://github.com/pathlyapp/steerable/compare/v0.14.28...v0.14.29) - 2026-12-09

### Fixed

- **runtime:** Continue after an empty mid-task turn.

## [0.14.28](https://github.com/pathlyapp/steerable/compare/v0.14.27...v0.14.28) - 2026-12-09

### Added

- **shell-web:** Show brand logos on provider settings.

## [0.14.27](https://github.com/pathlyapp/steerable/compare/v0.14.26...v0.14.27) - 2026-12-09

### Added

- **shell:** Sync the model catalog and add image generation slots.

## [0.14.26](https://github.com/pathlyapp/steerable/compare/v0.14.25...v0.14.26) - 2026-12-08

### Added

- **shell-web:** Show model details and thinking effort in the picker.

## [0.14.25](https://github.com/pathlyapp/steerable/compare/v0.14.24...v0.14.25) - 2026-12-08

### Fixed

- **shell-web:** Place the home footer below the centered composer.

## [0.14.24](https://github.com/pathlyapp/steerable/compare/v0.14.23...v0.14.24) - 2026-12-08

### Changed

- Lockstep package and runtime alignment for `0.14.24`.

## [0.14.23](https://github.com/pathlyapp/steerable/compare/v0.14.22...v0.14.23) - 2026-12-08

### Fixed

- **shell-web:** Keep process and answer sections separate.

## [0.14.22](https://github.com/pathlyapp/steerable/compare/v0.14.21...v0.14.22) - 2026-12-07

### Fixed

- **shell:** Propagate terminal failure kinds.

## [0.14.21](https://github.com/pathlyapp/steerable/compare/v0.14.20...v0.14.21) - 2026-12-07

### Changed

- **engine:** Adopt rust-v1.0.16 artifacts.

## [0.14.20](https://github.com/pathlyapp/steerable/compare/v0.14.19...v0.14.20) - 2026-12-07

### Added

- **runtime:** Retry empty model turns with execution intent.
- **shell:** Home footer prompt slot for pack onboarding.

## [0.14.19](https://github.com/pathlyapp/steerable/compare/v0.14.18...v0.14.19) - 2026-12-06

### Added

- **shell:** Redesign plugin settings workbench.

## [0.14.18](https://github.com/pathlyapp/steerable/compare/v0.14.17...v0.14.18) - 2026-12-05

### Added

- **shell:** Home onboarding card, starter grid, and chat model picker.

## [0.14.17](https://github.com/pathlyapp/steerable/compare/v0.14.16...v0.14.17) - 2026-12-05

### Fixed

- Typing in a long chat no longer reads every historical message on each keystroke.
- Desktop paste works again after an approval request or question closes.
- The terminal panel can open a separate shell while the agent uses the primary terminal.

## [0.14.16](https://github.com/pathlyapp/steerable/compare/v0.14.15...v0.14.16) - 2026-12-04

### Added

- **shell:** Cut idle routing cost and attribute usage by connection.

### Changed

- **engine:** Adopt Rust artifacts 1.0.15.

## [0.14.15](https://github.com/pathlyapp/steerable/compare/v0.14.14...v0.14.15) - 2026-12-04

### Fixed

- **shell-web:** Keep composer toolbar pills on one line.

## [0.14.14](https://github.com/pathlyapp/steerable/compare/v0.14.13...v0.14.14) - 2026-12-04

### Fixed

- **shell, shell-web:** Language, color scheme, and interface size persist across restarts. They are stored in the user data directory and applied before the first paint, including when a desktop launch uses a new loopback port.

## [0.14.13](https://github.com/pathlyapp/steerable/compare/v0.14.12...v0.14.13) - 2026-12-03

### Added

- **shell:** Save more than one model provider connection.

## [0.14.12](https://github.com/pathlyapp/steerable/compare/v0.14.11...v0.14.12) - 2026-12-03

### Changed

- **shell-web:** Interface size scales captions that were fixed in pixels. The 100% setting uses a 110% root font size, and body text is `0.75rem` instead of `12px`.

## [0.14.11](https://github.com/pathlyapp/steerable/compare/v0.14.10...v0.14.11) - 2026-12-03

### Added

- **shell:** Theme and interface size. Settings can follow light, dark, or the system appearance. The browser scales text, spacing, and controls together. The desktop client keeps using webview zoom. A portable bundle can carry the color scheme and the scale.

### Changed

- **runtime:** Full access rejects forced deletes outside temp directories instead of asking. `rm -f` and the Windows and PowerShell equivalents are denied so the agent retries without the force flag, or runs them inside `/tmp`. Privilege-escalation commands are denied the same way. Outward submissions still ask. The local-exec skill says not to add `-f` by habit.

## [0.14.10](https://github.com/pathlyapp/steerable/compare/v0.14.9...v0.14.10) - 2026-12-02

### Added

- **shell, runtime, sidecar:** Quieter sandbox approvals. Files, commands, and snippets inside the workspace run without a prompt. Full access runs local reads, writes, and scripts without a prompt, and still asks before destructive commands and outward submissions. Already-installed snippet packages are not treated as new installs. Allowing a folder applies to the current turn, and an always-allow decision stays valid across chats when only the chat workspace changes. A safe command prefix can be remembered from the approval card. A running turn accepts `chat.grant_roots` and `sandbox.wrap`.

## [0.14.9](https://github.com/pathlyapp/steerable/compare/v0.14.8...v0.14.9) - 2026-12-02

### Added

- **shell-web:** First-run model API key guide. When the host has no stored key, no provider environment variable, and a provider that requires one, the empty chat and an open conversation show a setup card and a missing-key mark on the model picker. Sending holds the draft, opens model settings, and sends the message after a key is saved or the provider is switched to a local keyless gateway. A custom gateway and a failed credential read do not block sending.

## [0.14.8](https://github.com/pathlyapp/steerable/compare/v0.14.7...v0.14.8) - 2026-12-02

### Added

- **shell-web:** Narrow chat layout. The composer toolbar collapses by container width so the model name stays readable while permission and Plan labels become icons, popovers stay inside the composer, and the chat column remains at least 320px when the sidebar or right panel is dragged.
- **shell, shell-web:** Reveal a file in its folder. `POST /api/v2/local/open-path` with `reveal: true` selects the file in Finder (`open -R`), Explorer (`/select`), or a FreeDesktop file manager (`ShowItems`). Deliverable menus and the Outputs list use that path.
- **shell-web:** Selection stays in the active surface. The transcript, composer, and right panel are separate selection scopes, chrome and diff gutters stay unselectable, and Select All applies only to the focused scope.

### Changed

- **shell-web:** Wide Markdown tables scroll horizontally. Unified diffs show old and new line numbers, a sign column, word-level highlights, and a code column that copies without the gutter.

## [0.14.7](https://github.com/pathlyapp/steerable/compare/v0.14.6...v0.14.7) - 2026-12-01

### Added

- **shell, shell-web, runtime:** End-to-end long-term memory closure — Turn-1 `<untrusted_memory_note>` prefix anchoring and mid-session `[memory delta]` updates outside `systemPrompt` (preserving prompt KV cache), authoritative project-folder vs `'default'` workspace routing, `off | ask | auto` 3-state tool and approval gating (`mode: 'auto_local'` auto-allow in `WorkspaceAutoApprover` and `reverse-approval`), built-in `15-memory` skill (`tool:memory_propose`), zero-cost signal-gated post-turn `auto-extractor` with secret redaction, project switcher on `Settings → Memory`, inline assistant `MemorySaveNoticeBar` (`Edit` deep-link + tombstone `Withdraw` sync), and `/memory` + `/refine` composer slash commands.

### Fixed

- **shell, shell-web:** Wire `defaultStore` / `activeStore` into `ToolRouter` and `reverse-tools` so `memory_*` tools execute during CoreLoop turns instead of failing without an active store, parse truncated 300-char CoreLoop `resultPreview` envelopes for saved-memory metadata, and resolve legacy stored placeholder chat titles through `t('New conversation')` while preserving explicit user renames.

## [0.14.6](https://github.com/pathlyapp/steerable/compare/v0.14.5...v0.14.6) - 2026-12-01

### Added

- **shell-web, pack-sdk:** Codex-style Settings center redesign — in-place `SettingsSidebar` with 4-group taxonomy (`General`, `Extensions`, `Data & Security`, `About`), keyword filter (`/`), `⌘,` / `Ctrl+,` / `Escape` roundtrip navigation with unsent chat draft preservation (`chat-draft-store`), lazy single-subpage mounting, borderless `SettingSection` / `SettingRow` / `SettingSwitch` / `SettingSegmented` primitives, and optional `group` / `description` / `keywords` metadata on `PackSettingsPanelContribution`.

### Fixed

- **shell-web:** Register missing `--color-agent-background`, `--color-agent-card`, `--color-agent-primary`, `--color-agent-primary-foreground`, `--color-agent-success`, and `--color-agent-warning` Tailwind v4 `@theme` tokens in `src/styles/index.css` so segmented controls and primary action buttons render crisp contrast across all downstream apps.

## [0.14.5](https://github.com/pathlyapp/steerable/compare/v0.14.4...v0.14.5) - 2026-12-01

### Added

- **shell-web, pack-sdk:** Custom deliverable file preview registry (`registerFilePreview` in `@steerable/pack-sdk/web`) with inline Markdown deliverable cards (`DeliverableFileCard` for generated `.pptx`, `.docx`, `.xlsx`, `.pdf`, `.html`, and `.svg` paths), automatic preview drawer reveal on verified deliverables, single-chip exploration process summaries (`Explored · ...`), and `[next_steps]` block deduplication on final assistant replies.
- **shell-web:** Turn-scoped sticky todo progress bar (`TurnTodoStrip`) docked above the composer, centered welcome composer (`HeroComposer`) with inline project selector (search filter + direct local folder picker), execution policy pill (`ExecPolicyPicker`: `Ask first` vs `Auto-run`), conversational `Plan` mode toggle (`ModePlanToggle`), and left-sidebar quick chat search (`⌘K` / `Ctrl+K`), empty-project creation CTA, and collapsed rail quick actions (`New chat`, `Plugins`, `Settings`).

### Changed

- **engine:** Adopt Rust engine artifacts `1.0.14` — proactively offload base64 tool images from settled prior turns when serialized request size crosses 50% of `max_request_bytes` (`2 MiB`), preventing premature context compaction after multi-step browser or screenshot tool runs while preserving current-turn images and user uploads intact.
- **shell-web:** Unify the left sidebar onto a single `20px` alignment axis (`224px` default width), compact `SidebarAccount` into a single `28px` status-and-balance row, and hide the redundant total-chat footer once all history pages are loaded.

## [0.14.4](https://github.com/pathlyapp/steerable/compare/v0.14.3...v0.14.4) - 2026-11-30

### Added

- **protocol, shell, shell-web, cli:** Conversational Plan mode aligned with Codex: shared `<proposed_plan>` and ```` ```plan ```` parser in `@steerable/agent-protocol` (preserving nested code fences), 3-phase `Explore -> ask_user -> <proposed_plan>` planning skill, session-scoped mode state (new chats default to Agent), `Shift+Tab` and `/plan` shortcuts, localized mode pills, rich plan cards with 3-way execution handoff (execute in place, execute in a fresh chat, or keep refining), and TUI parity (`/plan <goal>`, amber plan border, `/exec`).

### Changed

- **engine, shell:** Adopt Rust engine artifacts `1.0.13` — Plan mode strips and rejects `todo_write`, `run_code`, `run_js`, and `wait_js` (including delegated subagents), omits write-capable `coder` subagent profiles, and skips `TodoTurnHooks` so unfinished prior todos cannot deadlock read-only planning turns.

### Fixed

- **shell-web:** Render unlinked project badges inside chats as a compact folder-plus icon button, and dismiss project/agent menus via `pointerdown` and `Escape` without swallowing neighbor button clicks.

## [0.14.3](https://github.com/pathlyapp/steerable/compare/v0.14.2...v0.14.3) - 2026-11-30

### Added

- **protocol, shell, cli:** Shared shell-command classifier and tool-transcript helpers in `@steerable/agent-protocol` (`ls` / `cat` / `rg` become list, read, and search verbs; truncated JSON envelopes unwrap; diffs, skills, and head-and-tail output previews are computed once for the web shell and the CLI).
- **shell, ui, cli:** Turn transcripts collapse a single-agent reply to the elapsed time, group successful exploration onto one summary line, and render an unframed process stream. Routine success durations and sandbox badges stay hidden; slow calls, failures, unsandboxed runs, and approval prompts stay visible. Images, diffs (`+N -M`), skills, web results, and todos render as the thing they changed, and long command output keeps both the head and the tail.
- **shell:** `view_image` payloads are snapshotted under the chat attachments directory so thumbnails still load after the agent deletes the temporary file. The context meter reads persisted turn usage instead of treating cumulative prompt tokens as the window size.

### Changed

- **shell, runtime, cli:** The default DeepSeek model is `deepseek-flash`. Saved settings that still name the retired `deepseek-chat` model on `api.deepseek.com` migrate on startup and keep the user's key.

### Fixed

- **runtime:** Tool calls whose arguments are not an object are rejected as retryable before approval or dispatch.
- **approval:** Stored approval decisions and policy rules ignore non-string decision values, a corrupt policy file fails closed to the interactive approver, and writing a session decision preserves the `_by_policy` bucket.

## [0.14.2](https://github.com/pathlyapp/steerable/compare/v0.14.1...v0.14.2) - 2026-11-28

### Added

- **shell, security:** Add `scrubToolSubprocessEnv`, `registerProtectedEnvKeys`, `redactSubprocessText`, and `isProtectedHostEnvKey` in `@steerable/agent-shell` to strip host-only platform secrets (`DEEPPATH_*`, `ETOWN_*`, `*_DATABASE_URL`, `*_JWT_SECRET`, `*_INTERNAL_*`, `*_SIGNING_KEY`) from local tool and persistent shell subprocess environments while preserving user and runtime variables, plus `registerGlobalSecret` on `SecretRedactor` so host bootstrap secrets are scrubbed across transcripts, logs, spills, memories, and diagnostic bundles.

## [0.14.1](https://github.com/pathlyapp/steerable/compare/v0.14.0...v0.14.1) - 2026-11-27

### Fixed

- **shell-web:** Preserve the `useChatStream` message array when attaching live `messageMetadata` from `message_id` SSE events, preventing multi-turn stream state from dropping messages while keeping immediate structured `TurnFailureCard` rendering on live stream errors.

### Added

- **cli, docs:** Document `--require-license` and `--license-file` flags in `docs/cli.md` for `preflight` and `diag-bundle` CLI flag parity.

## [0.14.0](https://github.com/pathlyapp/steerable/compare/v0.13.1...v0.14.0) - 2026-11-27

### Breaking Changes

- **runtime:** Classify HTTP `413` responses unconditionally as `context_overflow` across all providers regardless of response body format, preserving structured `failureInfo` (`statusCode`, `provider`, `traceId`) across `Continue` and session resume flows.

### Added

- **runtime, sidecar:** Wire-byte request estimator with a `4 MiB` `max_request_bytes` compaction threshold and tiered tail-image offload (`10 -> 4 -> 2 -> 0` preserved images with `[Image offloaded due to request size budget — original path: ...]` placeholders), authoritative `agent.session.compact` (supporting partial compaction via `focus`, `keepHeadTurns`, and `keepTailMessages`) and `agent.session.context_status` JSON-RPC methods, plus pre-summarizer `compaction_start` write-ahead journaling for crash-safe summary reuse.
- **shell, ui:** `ContextUsagePill` near the chat composer (effective context occupancy, prompt-cache hit ratio, compaction count, and one-click compact), `/compact [focus]` slash command, `compact-and-retry` failure recovery action, ingress `image-normalizer` (`<= 1568px` bounding box while preserving lossless originals on disk), `'license'` `TurnFailureKind` and non-retryable `TurnFailureCard` (`open-license-settings`), and `@steerable/pack-sdk/web` `topBanners` layout slot.
- **cli, sidecar:** `license.status`, `license.reload`, and `license.verify` sidecar RPC wrappers, `steerable-cli preflight --require-license [--license-file <path>]`, and `diag-bundle` `license-status.json` export with license signature redaction.

### Changed

- **engine:** Adopt Rust artifacts `1.0.12` (full native `CompactionHooks` parity with Python, `cached_prompt_tokens` extraction, crash-safe `HistoryCompactionJournal`, and compile-time `--features licensed` `keel-license` Ed25519 / RFC 8785 JCS / 24h monotonic clock guard).

## [0.13.1](https://github.com/pathlyapp/steerable/compare/v0.13.0...v0.13.1) - 2026-11-26

### Fixed

- **runtime, shell, pack-testkit, spec:** Declare cross-language tool presentations for `ui_surface_render`, `memory_search`, `memory_read`, and `memory_propose` across Python and TypeScript, add canonical block conformance fixtures for `OutcomeReconcilePayload` and `UiSurfacePayload`, and include the `@steerable/pack-testkit` unit test suite in CI.

## [0.13.0](https://github.com/pathlyapp/steerable/compare/v0.12.8...v0.13.0) - 2026-11-26

### Added

- **shell, security:** Unified `Principal` and `OriginChannel` turn context (`im` / `webhook` channel confinement), AES-256-GCM `CredentialBroker` with cross-origin redirect header stripping, unified `SecretRedactor` across transcripts, logs, spills, memories, and diagnostic bundles, runtime `/api/v2/auth/bootstrap`, `ApplicationManifest` switching (`steerable-cli app list|use|reset`), and `?safe=1` Safe Recovery Mode.
- **protocol, runtime, shell:** Sealed `RejectedBeforeEffect` boundaries, mandatory human sign-off for `outward` actions (never auto-approved by unattended mode or session cache), `outcome_unknown` non-retryable tool settlement with `OutcomeReconcileCard` (`POST /api/v2/chats/:id/reconcile`), and `policyDigest`-scoped `allow_always` rules (`_by_policy`).
- **ui, shell, cli:** Controlled `UiSurface` v1 (`UiSurfaceCard`, `UiSurfaceWorkbench`, ASCII TUI fallback) with real-time `$source` SHA-256 drift detection (`409 UI_STALE`) and idempotent command receipts, plus `DeliverableVerifier` immutable snapshot archiving and `FactChainDrawer` claim-to-source provenance inspection.
- **runtime, memory:** Guarded `SideCallPort` (16 KiB input truncation, secret redaction, main-turn abort cascade, independent `caller` spend attribution), `PromisedActionContinuationHooks` single-nudge guard, automatic conversation title refresh, and Host-isolated dual-layer `MEMORY.md` + Zero-Trust RSI (`user | workspace | tenant` scopes, Seatbelt/bwrap sandbox read-deny on raw memory storage, 30-day auto-expiry, permanent revoke tombstones, `MemorySettingsPanel`, `/memory`, and `/refine`).
- **pack-testkit, cli, guards:** Published `@steerable/pack-testkit` (`createPackTestHost` and AST boundary checks), signed external `.spack` loading (Ed25519 + SHA-256 + symlink refusal), `steerable-cli pack init|test|bundle`, `preflight`, `diag-bundle`, and `site-eval`, plus five repository AST architecture guards.

### Changed

- **engine:** Adopt Rust artifacts `1.0.11` (`SideCallPort`, `PromisedActionContinuationHooks`, `outward` / `outcome_unknown` enforcement, and `ring::digest::SHA256` `policyDigest` verification).

## [0.12.8](https://github.com/pathlyapp/steerable/compare/v0.12.7...v0.12.8) - 2026-11-25

### Added
- **release:** Added `scripts/release/changelog.py` to promote the `[Unreleased]` section, aggregate commits with optional LLM rewriting, and sync `docs/changelog.md`.
- **shell:** In-app update release notes are now displayed in the desktop shell.

## [0.12.7](https://github.com/pathlyapp/steerable/compare/v0.12.6...v0.12.7) - 2026-11-24

### Added

- **shell, runtime:** Multiline IME-safe chat composer input, stop-and-edit turn resubmission from an active stream, and live inline `todo_write` progress rendering during turns.

## [0.12.6](https://github.com/pathlyapp/steerable/compare/v0.12.5...v0.12.6) - 2026-11-18

### Added

- **shell:** Extracted reusable `TurnProcessTimeline` component for consistent collapsible tool, reasoning, and sub-agent timeline presentation across chat surfaces.
- **sidecar:** Hardened `web_search` and `web_fetch` provider fallback and response sanitization.

## [0.12.5](https://github.com/pathlyapp/steerable/compare/v0.12.4...v0.12.5) - 2026-11-18

### Added

- **demo, ui:** Interactive browser playbook with complete mock endpoints, 14 card stories, and design-token reference in Storybook.

### Fixed

- **sidecar:** Omit sub-agent `reasoningEffort` hints when the parent model exposes no reasoning effort control.
- **ui:** Darken card muted fallback and badge text colors to meet WCAG AA contrast ratios.

## [0.12.4](https://github.com/pathlyapp/steerable/compare/v0.12.3...v0.12.4) - 2026-11-17

### Added

- **shell:** Stream pack-route binary files over HTTP with `Range` request support so large PDFs, spreadsheets, and media previews load without base64 memory bloat.

### Fixed

- **shell:** Keep pack-route integration tests product-neutral.

## [0.12.3](https://github.com/pathlyapp/steerable/compare/v0.12.2...v0.12.3) - 2026-11-17

### Fixed

- **release:** Bind reusable publish workflows (`publish-npm.yml`, `publish-pypi.yml`, `sidecar-build.yml`) to the explicit tag ref and enforce `check_lockstep_versions.py` ahead of registry uploads.

## [0.12.2](https://github.com/pathlyapp/steerable/compare/v0.12.1...v0.12.2) - 2026-11-16

### Fixed

- **shell:** Preserve text and image pastes in the desktop WKWebView chat composer via the host menu paste bridge.

## [0.12.1](https://github.com/pathlyapp/steerable/compare/v0.12.0...v0.12.1) - 2026-11-13

### Changed

- **runtime:** Report each turn's cumulative token and cost spend across parent and child agents instead of enforcing a hard tree cap.
- **engine:** Adopt Rust artifacts `1.0.10`.

### Fixed

- **runtime:** Persist sub-agent closed state across session hydration so closed children remain closed on reload.

## [0.12.0](https://github.com/pathlyapp/steerable/compare/v0.11.1...v0.12.0) - 2026-11-13

### Added

- **shell:** Display per-turn sub-agent token and spend breakdown inside the child agent inspection panel.

## [0.11.1](https://github.com/pathlyapp/steerable/compare/v0.11.0...v0.11.1) - 2026-11-13

### Fixed

- **sidecar:** Parse named `.py` scripts in-process during preflight syntax checks so scripts sharing a Python stdlib module name execute cleanly.

## [0.11.0](https://github.com/pathlyapp/steerable/compare/v0.10.3...v0.11.0) - 2026-11-12

### Added

- **runtime:** Peer messaging across the sub-agent spawn tree and a shared session task board for multi-agent coordination.

## [0.10.3](https://github.com/pathlyapp/steerable/compare/v0.10.2...v0.10.3) - 2026-11-11

### Fixed

- **shell:** Mark turns interrupted by a crashed sidecar process distinctly rather than settling them as normal completions.

## [0.10.2](https://github.com/pathlyapp/steerable/compare/v0.10.1...v0.10.2) - 2026-11-11

### Fixed

- **shell:** Hydrate interrupted-turn recovery cards immediately without blocking on child-agent index loading.

## [0.10.1](https://github.com/pathlyapp/steerable/compare/v0.10.0...v0.10.1) - 2026-11-10

### Changed

- **engine:** Adopt Rust artifacts `1.0.9`, preserving partial assistant replies when a turn is stopped mid-stream.

## [0.10.0](https://github.com/pathlyapp/steerable/compare/v0.9.2...v0.10.0) - 2026-11-09

### Added

- **multi-agent:** First-class persistent sub-agents with durable lifecycles, addressable handles, and structured delegation events.

## [0.2.0](https://github.com/pathlyapp/steerable/compare/v0.1.0...v0.2.0) (2026-05-15)

### Features

* add json-schema-to-typescript dependency and enhance agent protocol models
* integrate Storybook for UI components and enhance documentation
* **release:** wire autonomous publish pipeline (npm + PyPI)

### Bug Fixes

* **ci:** declare workspace packages in dev group so uv sync installs them
* un-ignore packages/sidecar/build/ source toolchain
