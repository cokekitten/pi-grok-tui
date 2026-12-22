# Changelog

## [0.3.13] - 2026-12-23

### Fixed

- Fix `TypeError: Cannot read properties of undefined (reading '0')` crash on mouse events in Pi 1.11.0+ caused by writing Pi 1.6–1.10 plain `{ width, children, parts, lines }` objects into `Container.childLines`, which Pi 1.11 refactored into a `ChildLines` class holding `{ width, children, entries, height, joined }` plus `joinLines()` / `anchorAt()` / `rowOf()`:
  - Add `extensions/child-lines.ts` to probe the host `Container.childLines` format once and construct version-matched `childLines` across Pi < 1.6 (`mouseLayout`), Pi 1.6–1.10 (`parts`), and Pi 1.11+ (`ChildLines` instances via `O(1)` `Object.create(proto)` with constructor fallback and safe `undefined` fallback for unknown future shapes).
  - Update `extensions/custom-message-collapse.ts`, `extensions/thinking-patch.ts`, and `extensions/work-rollup.ts` so native `Container.handleMouse`, `renderChildLines` reuse across `/reload`, and Pi 1.11 `ScrollView` resize anchoring all work without re-rendering or breaking `O(1)` clean-frame / `O(dirty)` tail-streaming / `O(log S)` mouse-routing fast paths.

## [0.3.12] - 2026-12-17

### Fixed

- Eliminate long-session scroll, hover, and streaming stalls across multi-thousand-turn transcripts:
  - Track mutations per container in `parent-stamp.ts` instead of bumping global `chatLayoutVersion` from every unrelated `Container` (status spinners, widgets, overlays), and cache `lastCloserIndex` so `isNodeInUnclosedChatTurn` is `O(1)`.
  - Make `work-rollup.ts` scans incremental from the dirty suffix, short-circuit `hasOpenRollupHeaderAbove` in `O(1)` for tail appends / sessions without expand overrides (16k-entry build 48.2s → 0.65s), add an `O(1)` clean-frame / `O(dirty)` tail-streaming fast path to `chatContainer.render`, and binary-search `slotLineOffsets` in `chatContainer.handleMouse` (`O(log S)`).
  - Paint fullscreen fold hover in a viewport-only post-pass on `TuiAltScreen.applySearchHighlights` and schedule hover/wheel hover-clear via `requestViewRender()` so mouse motion and wheel scrolling reuse Pi's cached transcript with zero `chatContainer.render` calls.
  - Index `prompt-jump` user rows per transcript array (`O(log U)` lookup), populate/restore Pi 1.6+ `childLines` on managed custom/assistant/tool/user components, and cache finished `extractCodemodeCalls` arrays.

## [0.3.11] - 2026-11-21

### Fixed

- Keep the MCP server in collapsed tool titles instead of showing only the last name segment: `mcp__browse__execute` rendered as a bare `Execute` (once as the `codemode` header and again as the tree row `└ ✓ Execute 24ms`, so a browse-driven `codemode` row looked like it had no details at all). MCP names now title-case as `<Server> · <Tool>` (`Browse · Execute`, `Browse · Click`; a two-part `mcp__<server>` keeps just the server), and the fallback argument preview also reads `code`, `script`, `js`, `expression`, `ref`, `selector` and `text`, so page-driving tools show what they ran (`Browse · Execute \`await page.click('.x')\``) rather than a bare verb.
- Collapse a finished single-call `codemode` row in an open turn to one line: the `◆ <title>` header and the `└─ ✓ <title> 24ms` tree row printed the same text twice (most visible with MCP tools, where both read just `Execute`). A single healthy call now renders as one chrome line whose first click opens the script directly (the calls view has nothing of its own to show), while a failed call keeps its row so the error text stays visible and turns with two or more calls keep the full tree.
- Repaint a `codemode` row when its resolved display level changes, not only when the auto-tree flag flips: a click override cleared while seeding a work rollup (or a single-call row that no longer opens the calls view) left the row painted in its stale FULL body until the next unrelated relayout.

- Preview extension-tool arguments in chrome titles instead of a bare name: `subagent` (`◆ Subagent \`researcher\``), `subagent_supervisor` / `contact_supervisor` (`action` / `reason`), `memory_write` / `memory_forget` (`target` / `match`), background-task tools (`id`, and `task_ids` as `bg-1 +2`), `ask_user` (`question`) and `scratchpad` (`action` wins over the free-text `text`).

## [0.3.10] - 2026-11-16

### Fixed

- Eliminate per-frame `O(N)` / `O(N²)` scroll and hover overhead introduced by `0.3.9` work rollups on large transcripts:
  - Cache child classifications, `WorkRollupScan` results, `WorkRollupSummary` aggregations, and slot-identity frame assembly in `work-rollup.ts` (in-place slice patching when hover moves between rows without changing heights), avoiding per-frame `Date.parse`, wall-time regexes, `extractCodemodeCalls`, and 6,000+ object/array allocations + GC churn.
  - Stamp self-verifying `O(1)` sibling indices and container metadata in `parent-stamp.ts` (replacing repeated `siblings.indexOf(...)` and full-container walks across every `Container.render`), and walk local neighbors in `collapsibleRun` instead of `siblings.map(classifySibling)`.
  - Cache finished `AssistantMessageComponent`, `ToolExecutionComponent`, and `UserMessageComponent` render line arrays and `mouseLayout`s by child array identity, and key `ThinkingScrollComponent` on its own fold hover state instead of global `hoveredFoldId` (`chat.render` ~18.4ms → ~1.7ms on a 6,222-child session; full wheel frame ~29.1ms → ~11.5ms).

## [0.3.9] - 2026-11-16

### Added

- Turn work rollup with total duration: automatically merges contiguous stacks of ≥2 finished work blocks (`Thought`, tools, `codemode` nested calls, `subagent`, and custom chrome rows — including leading `Thought` blocks inside the prose message) into a single clickable `◇ Thought · Read …, Wrote …, Ran … · <duration>` summary row once closed by assistant prose OR by an interrupting user message / turn boundary, while keeping in-progress turns at the tail expanded live; expanding the rollup renders inner `codemode` blocks in compact single-line form, and clicking the top `◇` header folds the stack back.
- Transparent 2-zone `codemode` rendering: keeps the `├─ / └─` nested call list visible throughout active turn execution until the turn closes, leniently parses 200-char truncated JSON `args` previews, and splits expanded `codemode` blocks into two independent fullscreen hover/click zones — clicking the **title row** collapses directly to 1 line, while clicking the **lower call-list / script body** cycles the 3-state view (`collapsed` → `calls` → `full` with preserved `CodeHighlighter` JS syntax colors) without merging sibling `codemode` rows into `◇ Ran N tools`.

### Fixed

- Re-open fold hyperlinks across Pi 1.5 `ScrollView` / `compositeTuiLine` leading `SEGMENT_RESET` (`ESC[0m` + bare OSC 8 close at column 0) in `injectFoldRow` so fullscreen mouse clicks reliably hit fold targets when the scrollbar is active, and lazily self-heal pre-existing `AssistantMessageComponent` instances on first paint after `/reload`.
- Collapse extension-rendered `CustomMessageComponent` and `CustomEntryComponent` blocks (`pi-subagents` supervisor requests, `subagent_supervisor_reply` custom entries, steering/watchdog/slash notices, `pi-intercom` cards, and background-task notices) to a single Grok `◇` chrome row in compact mode instead of painting native purple `customMessageBg` boxes or multi-line wireframe cards.
- Re-style pre-existing `ToolExecutionComponent`, `CustomMessageComponent`, and `CustomEntryComponent` instances lazily on their first paint after `/reload` (and re-stamp `chatContainer` children populated before `session_start` re-installs patches), fixing purple `[subagent]` blocks surviving `/reload`.
- Strip `customMessageBg`, unwrap inner `MouseRegion` / `handleMouse` interceptors, and attach full-block fold markers when expanded via fullscreen click or `Ctrl+O`, while keeping tight 1-line chrome stacking and 1-line body gaps synchronized across sibling tool/custom toggles.
- Make `InteractiveMode.setToolsExpanded(false)` a no-op when tools are already collapsed (`chrome` / `truncated`), matching native Pi so extensions like `pi-subagents` calling `ctx.ui.setToolsExpanded(false)` on every `subagent` run no longer wipe per-row click expansions or trigger a full-chat relayout, and keep a click-expanded standalone tool open if a consecutive collapsible tool joins its run.

## [0.3.8] - 2026-11-15

### Fixed

- Cache rendered line arrays across fullscreen scroll frames for `clickableChromeChild`, `wrapFoldBodyComponent`, marked `Text` fold bodies, `UserMessageComponent` boundary anchors, and the `prompt-jump` top strip, and clear stale `hoveredFoldId` on wheel input. Previously every scroll frame re-ran `truncateToWidth` (`Intl.Segmenter`), fold-marker regexes, and array/string allocations across every off-screen tool and custom message in the transcript (`doc.render` ~10.9ms → ~1.9ms on a 736-entry session, bringing full `doRender` from ~19.4ms down to native Pi's ~9.8ms).

## [0.3.7] - 2026-11-15

### Fixed

- Chrome mode no longer replaces a custom message that an extension renders itself. The collapse patch cleared `CustomMessageComponent.customComponent` and drew `[customType] first line` for every `custom_message`, which bypassed Pi's registered message renderers: pi-subagents supervisor requests showed as `[subagent_supervisor_request] Subagent needs a supervisor decision. Run: …` instead of `[subagent] worker needs a decision`, pi-intercom cards lost their layout, and both lost their request body beyond 72 characters. The patch now runs the renderer first and only falls back to the one-line chrome row when no renderer is registered or it declines to render. Messages without a renderer (background tasks, web search notices) still collapse to one line.

## [0.3.6] - 2026-11-14

### Fixed

- Collapsing an image-bearing tool result no longer leaves Pi's image caches out of sync. Pi 1.5 re-adds images with `previousImages[index]` whenever `imageSources[index]` still matches, so chrome mode dropping the images while keeping the sources made `updateDisplay` push `undefined` into the component's children — the next paint died with `TypeError: Cannot read properties of undefined (reading 'render')` inside `Container.render`. `imageSources` is now cleared with the images, and any undefined child is dropped before paint as a last line of defence.

## [0.3.5] - 2026-11-04

### Fixed

- Preserve Pi 1.5's streaming Markdown block/highlight caches by reusing assistant text and thinking components. Theme invalidation still refreshes cached colors.
- Consume deferred tool argument batches in compact/grouped tool views, avoiding redundant updates on later frames.
- Restore Markdown transformer chains for user bubbles, assistant text and visible thinking, including exact content width, streaming/final transitions and saved session-entry metadata. Transformer failures no longer prevent subsequent transformers from running.
- Adapt regression tests to deferred write rendering and the current fullscreen Ctrl+End binding.

### Added

- Reproducible local test-host setup that follows the managed Pi version (or accepts an explicit node_modules path), without bundling host peer dependencies.
- Package changelog for Pi 1.5's Extension Updates notices.

## [0.3.4] - 2026-10-17

- Preserve the native incremental write syntax-highlight cache when restyling tool output.
