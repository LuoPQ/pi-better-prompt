# Pi Better Prompt

OpenCode-style global prompt history, familiar keyboard text editing, and simple activity statuses for the [Pi coding agent](https://github.com/earendil-works/pi).

Pi normally reconstructs Up/Down history from the active session. This extension instead keeps one text history shared across sessions and projects, so `/new` no longer leaves prompt navigation empty. It also adds keyboard and fullscreen mouse text selection to Pi's main prompt editor (ported from pi-editor-selection), keeps submitted prompts visible in fullscreen mode, and replaces the generic working message with the agent's current activity.

## Policy

- Global across Pi sessions and working directories for the current user.
- Retains the newest **100** prompts.
- Trims surrounding whitespace and ignores empty prompts.
- Suppresses identical consecutive entries; the same prompt can appear again after a different entry.
- Persists interactive prompts before skill or prompt-template expansion.
- Persists submitted slash commands before Pi dispatches them, including built-in commands that bypass Pi's `input` event.
- Persists `!` and `!!` user shell commands.
- Uses oldest-to-newest seeding so Up retrieves the newest entry first.
- Skips malformed JSONL records and rewrites valid retained records on load.
- Uses a lock and atomic replacement to avoid lost updates between simultaneous Pi processes.

## Prompt editing

Pi's prompt editor has visible text selection:

- **Shift+Left/Right/Up/Down** extends or shrinks the selection in either direction, including wrapped lines; **Shift+Home/End** extends to the logical line start or end. The selection stays active until another editor action changes or clears it.
- **Backspace/Delete** removes the selected range; Pi's undo behavior is preserved.
- Typing or pasting replaces the selection. Large collapsed-paste markers remain atomic and deleting one paste preserves the others.
- **Cmd+A** selects the entire prompt.
- **Cmd+C** copies the selected prompt text (expanded paste markers included).
- **Cmd+X** cuts the selected prompt text; without a selection it retains Pi's normal assistant-message copy action.
- **Cmd+Z** undoes a prompt edit and does nothing when no undo is available; **Cmd+Shift+Z** redoes an undone edit.
- On macOS these use the Command (`super`) modifier, which the terminal must forward to Pi (for example via Kitty keyboard protocol or an iTerm2 key mapping such as `\x1b[97;9u` for Cmd+A).
- Replacement and cut are each a single undo unit; a new edit after undo clears redo history.

Selection works in both Pi's regular and fullscreen TUI modes. Terminal support for modified navigation sequences varies; modern terminals with the Kitty keyboard protocol work best, and Pi also recognizes common legacy Shift+Arrow sequences.

In fullscreen mode, prompt mouse selection is also available:

- Left-click moves the caret within the prompt.
- Drag with the left button to select prompt text; dragging above or below the prompt scrolls it and extends the selection.
- Double-click a word to select it.
- The mouse wheel scrolls a prompt that overflows by one visual line per notch and stops at the first and last line; prompts that fit leave the wheel to Pi.
- When Pi's **Fullscreen copy on select** setting is enabled, released selections are copied to the clipboard.

Mouse selection, double-click, wheel scrolling, and drag auto-scroll are available only in Pi's fullscreen TUI; the extension does not change Pi's TUI mode or settings.

When the prompt is submitted while the fullscreen transcript is scrolled up, the extension automatically returns the transcript to the bottom before Pi handles the submission. It observes actual editor submissions, so Enter combinations that insert a newline do not change transcript position. Regular terminal mode retains the terminal's native scrolling behavior.

The selection implementation is adapted from [pi-editor-selection](https://github.com/Gybra/pi-editor-selection).

## Activity status

While the agent is active, Pi's working row uses a compact one-word status:

- `Thinking...` while waiting for or processing model output
- `Searching...` while searching the web or project
- `Reading...` while reading files or web sources
- `Writing...` while writing or editing files
- `Running...` while executing shell commands
- `Responding...` while streaming response text
- `Working...` for unknown tools or mixed parallel operations

The status contains no filenames, queries, commands, or tool counts. Pi hides the working row normally when the agent becomes idle. Activity statuses are TUI-only.

## Requirements

- Pi 0.84.2 or newer
- Node.js 22.6 or newer
- TUI mode

## Install

This is a self-maintained fork at [LuoPQ/pi-better-prompt](https://github.com/LuoPQ/pi-better-prompt). Install the git package directly:

```bash
pi install git:github.com/LuoPQ/pi-better-prompt
```

Update to the latest pushed commit:

```bash
pi update git:github.com/LuoPQ/pi-better-prompt
```

Remove it:

```bash
pi remove git:github.com/LuoPQ/pi-better-prompt
```

For local development, load a checkout directly:

```bash
pi -e /path/to/pi-better-prompt/index.ts
```

Restart Pi after installing, updating, or removing, or run `/reload` in an existing session.

If an earlier npm copy is still registered, remove it first so it does not conflict with the git package:

```bash
pi remove npm:@janvitos/pi-better-prompt
```

The existing `prompt-history.jsonl` storage path is intentionally unchanged, so saved prompt history carries over automatically.

## Storage

History is stored at:

```text
~/.pi/agent/prompt-history.jsonl
```

If `PI_CODING_AGENT_DIR` changes Pi's agent directory, the file follows that directory. Each line is a versioned JSON record:

```json
{"version":1,"input":"Review this implementation"}
```

The file is created with user-only permissions where supported. Its contents are sensitive: prompts from unrelated projects are intentionally collected in one place and can become visible through Up/Down navigation in any project.

To reset history, exit all Pi processes and remove the file and any abandoned lock:

```bash
rm -f ~/.pi/agent/prompt-history.jsonl ~/.pi/agent/prompt-history.jsonl.lock
```

## Custom editor compatibility

Pi's editor API is last-writer-wins rather than true middleware. The extension loads history during `session_start`, then waits until Pi's subsequent `resources_discover` phase and installs its `SelectionEditor` (built on Pi's `CustomEditor`), seeding it with global prompt history.

Editors wrapped around `setEditorComponent`—such as `pi-open-tui`, which intercepts the editor factory—still decorate and frame the resulting `SelectionEditor`. An extension that registers its own editor factory before this one is replaced by `SelectionEditor`.

The extension can fully clear pre-seeded history from Pi's built-in editors. A third-party editor with a different private history implementation can receive global entries, but Pi currently exposes no public API with which to clear that editor's pre-existing entries.

**Residual limitation:** An extension that replaces the editor during or after `resources_discover` can overwrite `SelectionEditor`. Deferring also recreates the editor once during startup/reload; Pi preserves its text, but private transient state such as cursor position or undo state may reset.

## Differences from OpenCode

This extension follows OpenCode TUI's global-storage model, but intentionally adapts it to Pi:

| Behavior | OpenCode TUI | This extension |
|---|---|---|
| Scope | Global | Global |
| Retention | 50 | 100 |
| Format | Structured prompt and parts | Text only |
| Attachments | Restored | Not stored |
| Cleared drafts | Some are retained | Not retained |
| Shell input | Mode and parts retained | Canonical `!`/`!!` text |
| Slash commands | Retained | Submitted slash commands are retained as text |

Pi handles built-in slash commands before its extension `input` event. This extension records submitted slash commands at the TUI editor boundary before dispatch; extension slash commands also pass through the normal input path and are deduplicated. Images are omitted because Pi's public editor-history API accepts text only.

## Non-TUI modes

The package installs editor behavior only in TUI mode. RPC-, JSON-, print-, and extension-injected prompts are not added to global history.

## Development

Install the peer dependencies once so the tests can import Pi's runtime modules, then run the suite:

```bash
npm install --ignore-scripts --no-package-lock
npm test
npm pack --dry-run
```

Tests cover corruption recovery, normalization, retention, duplicate handling, concurrent writers, stale locks, editor seeding, session-history suppression, activity transitions and parallel tools, selection ranges, keyboard and fullscreen mouse selection, paste marker preservation, fullscreen submit scrolling, rendering, and cleanup.

## License

MIT
