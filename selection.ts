import {
	copyToClipboard,
	CustomEditor,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	decodeKittyPrintable,
	matchesKey,
	sliceByColumn,
	visibleWidth,
	type EditorTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

// Keyboard and fullscreen mouse selection are ported from pi-editor-selection:
// https://github.com/Gybra/pi-editor-selection (MIT, see THIRD_PARTY_NOTICES.md).

// Pi's internal fake-cursor markers (converted to [7m/[27m by pi-tui resolveFakeCursors).
const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const HOME = "\x1b[H";
const END = "\x1b[F";
const AUTOSCROLL_INTERVAL_MS = 50;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

export type Selection = { anchor: number; focus: number };

export interface SelectionEditorOptions {
	copyText?: (text: string) => Promise<void>;
	onCopyError?: (error: unknown) => void;
}

type EditorSnapshot = {
	state: { lines: string[]; cursorLine: number; cursorCol: number };
	pastes: Map<number, string>;
	pasteCounter: number;
};

type VisualSegment = {
	text: string;
	start: number;
	end: number;
	line: number;
	lineStart: number;
	lineEnd: number;
	last: boolean;
};

export function cursorToOffset(text: string, { line, col }: { line: number; col: number }): number {
	const lines = text.split("\n");
	const lineIndex = Math.max(0, Math.min(Math.trunc(line) || 0, lines.length - 1));
	const column = Math.max(0, Math.min(Math.trunc(col) || 0, lines[lineIndex]!.length));
	return lines.slice(0, lineIndex).reduce((offset, value) => offset + value.length + 1, 0) + column;
}

export function offsetToCursor(text: string, offset: number): { line: number; col: number } {
	const position = Math.max(0, Math.min(Math.trunc(offset) || 0, text.length));
	const before = text.slice(0, position).split("\n");
	return { line: before.length - 1, col: before.at(-1)!.length };
}

export function selectionRange(anchor: number, focus: number): { start: number; end: number } {
	return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
}

export function removeRange(text: string, anchor: number, focus: number): { text: string; cursor: number } {
	const { start, end } = selectionRange(anchor, focus);
	return { text: text.slice(0, start) + text.slice(end), cursor: start };
}

export function extendSelection(
	selection: Selection | undefined,
	previousOffset: number,
	nextOffset: number,
): Selection {
	return { anchor: selection?.anchor ?? previousOffset, focus: nextOffset };
}

export function selectionOnSegment(
	range: { start: number; end: number },
	segmentStart: number,
	segmentEnd: number,
): { start: number; end: number } | undefined {
	const start = Math.max(range.start, segmentStart);
	const end = Math.min(range.end, segmentEnd);
	return start < end ? { start: start - segmentStart, end: end - segmentStart } : undefined;
}

function nextGraphemeOffset(text: string, offset: number): number {
	const grapheme = graphemeSegmenter.segment(text.slice(offset))[Symbol.iterator]().next().value?.segment;
	return grapheme && grapheme !== "\n" ? offset + grapheme.length : offset;
}

export class SelectionEditor extends CustomEditor {
	private readonly editorKeybindings: KeybindingsManager;
	private selection?: Selection;
	private renderedTextRows = 0;
	private renderedSegments: VisualSegment[] = [];
	private mouseAnchor?: number;
	private mouseDragged = false;
	private lastPress?: { x: number; y: number; time: number };
	private mouseWordSelected = false;
	// Once a drag starts, the extension owns the selection: Pi's own one is tied to screen cells and cannot follow a scrolling prompt.
	private dragSelecting = false;
	private autoScroll?: { direction: 1 | -1; timer: ReturnType<typeof setInterval> };
	private redoStack: EditorSnapshot[] = [];
	private readonly copyText: (text: string) => Promise<void>;
	private readonly onCopyError: (error: unknown) => void;
	private readonly basePushUndoSnapshot: () => void;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		options: SelectionEditorOptions = {},
	) {
		super(tui, theme, keybindings);
		this.editorKeybindings = keybindings;
		this.copyText = options.copyText ?? copyToClipboard;
		this.onCopyError = options.onCopyError ?? (() => undefined);
		const editor = this as unknown as { pushUndoSnapshot(): void };
		this.basePushUndoSnapshot = editor.pushUndoSnapshot.bind(this);
		// Any new edit invalidates the redo history, matching standard editor behavior.
		editor.pushUndoSnapshot = () => {
			this.redoStack = [];
			this.basePushUndoSnapshot();
		};
	}

	handleInput(data: string): void {
		this.stopDragSelection();
		if (this.isShowingAutocomplete()) {
			this.selection = undefined;
			super.handleInput(data);
			return;
		}

		if (matchesKey(data, "ctrl+a")) {
			this.selectAll();
			return;
		}
		if (matchesKey(data, "ctrl+shift+z")) {
			if (!this.performRedo()) super.handleInput(data);
			return;
		}
		if (matchesKey(data, "ctrl+z")) {
			this.performUndo();
			return;
		}

		const cursor = this.getCursor();
		const shiftedArrow = matchesKey(data, "shift+left")
			? LEFT
			: matchesKey(data, "shift+right")
				? RIGHT
				: matchesKey(data, "shift+up")
					? UP
					: matchesKey(data, "shift+down")
						? DOWN
						: matchesKey(data, "shift+home")
							? HOME
							: matchesKey(data, "shift+end")
								? END
								: undefined;

		if (shiftedArrow) {
			const previousOffset = cursorToOffset(this.getText(), cursor);
			// Plain Up/Down browse history at visual boundaries; selection must never replace the prompt.
			const editor = this as unknown as {
				isOnFirstVisualLine(): boolean;
				isOnLastVisualLine(): boolean;
				moveToLineStart(): void;
				moveToLineEnd(): void;
			};
			if (shiftedArrow === UP && editor.isOnFirstVisualLine()) editor.moveToLineStart();
			else if (shiftedArrow === DOWN && editor.isOnLastVisualLine()) editor.moveToLineEnd();
			else super.handleInput(shiftedArrow);
			this.selection = extendSelection(
				this.selection,
				previousOffset,
				cursorToOffset(this.getText(), this.getCursor()),
			);
			return;
		}

		const range = this.selection
			? selectionRange(this.selection.anchor, this.selection.focus)
			: undefined;
		if (range && range.start < range.end) {
			if (matchesKey(data, "ctrl+x")) {
				this.cutSelection(range);
				return;
			}
			if (this.editorKeybindings.matches(data, "tui.input.copy")) {
				void this.copyText(this.selectedText(range)).catch(this.onCopyError);
				return;
			}
			if (
				this.editorKeybindings.matches(data, "tui.editor.deleteCharBackward") ||
				this.editorKeybindings.matches(data, "tui.editor.deleteCharForward") ||
				matchesKey(data, "shift+space") ||
				decodeKittyPrintable(data) !== undefined ||
				(data.length > 0 && !/[\u0000-\u001f\u007f-\u009f]/.test(data))
			) {
				const replacement = this.editorKeybindings.matches(data, "tui.editor.deleteCharBackward") ||
					this.editorKeybindings.matches(data, "tui.editor.deleteCharForward")
					? ""
					: matchesKey(data, "shift+space") ? " " : decodeKittyPrintable(data) ?? data;
				this.replaceSelection(range, replacement);
				return;
			}
		}

		this.selection = undefined;
		super.handleInput(data);
	}

	private selectAll(): void {
		const text = this.getText();
		this.selection = { anchor: 0, focus: text.length };
		const editor = this as unknown as {
			state: { lines: string[]; cursorLine: number; cursorCol: number };
			preferredVisualCol: unknown;
			snappedFromCursorCol: unknown;
			lastAction: unknown;
			cancelAutocomplete(): void;
		};
		editor.cancelAutocomplete();
		editor.state.cursorLine = Math.max(0, editor.state.lines.length - 1);
		editor.state.cursorCol = editor.state.lines.at(-1)?.length ?? 0;
		editor.preferredVisualCol = null;
		editor.snappedFromCursorCol = null;
		editor.lastAction = null;
		this.tui.requestRender();
	}

	private selectedText(range: { start: number; end: number }): string {
		const displayed = this.getText().slice(range.start, range.end);
		const editor = this as unknown as { expandPasteMarkers?(text: string): string };
		return editor.expandPasteMarkers?.(displayed) ?? displayed;
	}

	private cutSelection(range: { start: number; end: number }): void {
		const capturedText = this.getText();
		const capturedRange = { ...range };
		void this.copyText(this.selectedText(range))
			.then(() => {
				if (this.getText() !== capturedText || !this.selection) return;
				const current = selectionRange(this.selection.anchor, this.selection.focus);
				if (current.start !== capturedRange.start || current.end !== capturedRange.end) return;
				this.replaceSelection(current, "");
			})
			.catch(this.onCopyError);
	}

	private replaceSelection(range: { start: number; end: number }, replacement: string): void {
		const result = removeRange(this.getText(), range.start, range.end);
		result.text = result.text.slice(0, result.cursor) + replacement + result.text.slice(result.cursor);
		result.cursor += replacement.length;
		const pasteState = this as unknown as {
			pastes: Map<number, string>;
			pasteCounter: number;
		};
		const pastes = new Map(pasteState.pastes);
		const pasteCounter = pasteState.pasteCounter;
		this.selection = undefined;
		this.setText(result.text);
		// Pi exposes no public way to clear fullscreen selection; remove this when it does.
		if (this.tui.mode === "fullscreen") {
			(this.tui as unknown as { clearTextSelection?: () => void }).clearTextSelection?.();
			this.tui.requestRender();
		}
		// Pi's setText clears its private paste registry; preserve surviving IDs until Pi adds range edits.
		const remainingPasteIds = new Set(
			[...result.text.matchAll(/\[paste #(\d+)(?: \+\d+ lines| \d+ chars)?\]/g)].map(([, id]) => Number(id)),
		);
		pasteState.pastes = new Map([...pastes].filter(([id]) => remainingPasteIds.has(id)));
		pasteState.pasteCounter = pasteCounter;
		let offset = cursorToOffset(this.getText(), this.getCursor());
		while (offset > result.cursor) {
			super.handleInput(LEFT);
			const nextOffset = cursorToOffset(this.getText(), this.getCursor());
			if (nextOffset >= offset) break;
			offset = nextOffset;
		}
	}

	private captureSnapshot(): EditorSnapshot {
		const editor = this as unknown as {
			state: EditorSnapshot["state"];
			pastes: Map<number, string>;
			pasteCounter: number;
		};
		return structuredClone({
			state: editor.state,
			pastes: editor.pastes,
			pasteCounter: editor.pasteCounter,
		});
	}

	private performUndo(): boolean {
		const editor = this as unknown as { undoStack: unknown[]; undo(): void };
		if (editor.undoStack.length === 0) return false;
		const before = this.captureSnapshot();
		const undoLength = editor.undoStack.length;
		this.selection = undefined;
		editor.undo();
		if (editor.undoStack.length >= undoLength) return false;
		this.redoStack.push(before);
		this.tui.requestRender();
		return true;
	}

	private performRedo(): boolean {
		const snapshot = this.redoStack.pop();
		if (!snapshot) return false;
		this.selection = undefined;
		this.basePushUndoSnapshot();
		const editor = this as unknown as {
			state: EditorSnapshot["state"];
			pastes: Map<number, string>;
			pasteCounter: number;
			lastAction: unknown;
			preferredVisualCol: unknown;
			snappedFromCursorCol: unknown;
			removedTrigger?: unknown;
			cancelAutocomplete(): void;
			exitHistoryBrowsing(): void;
			onChange?: (text: string) => void;
		};
		Object.assign(editor.state, snapshot.state);
		editor.pastes = snapshot.pastes;
		editor.pasteCounter = snapshot.pasteCounter;
		editor.lastAction = null;
		editor.preferredVisualCol = null;
		editor.snappedFromCursorCol = null;
		if ("removedTrigger" in editor) editor.removedTrigger = undefined;
		editor.cancelAutocomplete();
		editor.exitHistoryBrowsing();
		editor.onChange?.(this.getText());
		this.tui.requestRender();
		return true;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.tui.mode !== "fullscreen") return super.handleMouse(event);
		if (this.isShowingAutocomplete()) {
			this.selection = undefined;
			this.mouseAnchor = undefined;
			this.mouseDragged = false;
			return super.handleMouse(event);
		}

		if (event.type === "wheel") return this.scrollWithWheel(event.wheelDelta ?? 0);
		if (this.dragSelecting) return this.handleDragSelection(event);

		if (event.type === "release" && this.mouseAnchor !== undefined) {
			if (!this.mouseDragged && !this.mouseWordSelected) this.selection = undefined;
			this.mouseWordSelected = false;
			this.mouseAnchor = undefined;
			this.mouseDragged = false;
			return undefined;
		}

		// Before the bounds check: a first drag that lands on the border must already scroll.
		if (event.type === "drag" && event.button === "left" && this.mouseAnchor !== undefined) {
			this.lastPress = undefined;
			this.mouseWordSelected = false;
			this.clearScreenSelection();
			this.dragSelecting = true;
			return this.handleDragSelection(event);
		}

		if (event.button !== "left" || event.y <= 0 || event.y > this.renderedTextRows) {
			return super.handleMouse(event);
		}

		if (event.type === "press") {
			this.selection = undefined;
			this.mouseDragged = false;
			super.handleMouse({ ...event, type: "click" });
			const now = Date.now();
			this.mouseWordSelected = this.lastPress !== undefined &&
				now - this.lastPress.time < 500 && this.lastPress.x === event.x && this.lastPress.y === event.y;
			this.lastPress = this.mouseWordSelected ? undefined : { x: event.x, y: event.y, time: now };
			if (this.mouseWordSelected) {
				const { line, col } = this.getCursor();
				const word = [...wordSegmenter.segment(this.getLines()[line] ?? "")]
					.find((part) => part.index <= col && col < part.index + part.segment.length);
				if (word?.isWordLike) {
					const start = cursorToOffset(this.getText(), { line, col: word.index });
					this.selection = { anchor: start, focus: start + word.segment.length };
				}
			}
			this.mouseAnchor = cursorToOffset(this.getText(), this.getCursor());
			this.tui.setFocus(this);
			return undefined;
		}

		return super.handleMouse(event);
	}

	// Pi keeps the cursor row visible on every render, so scrolling the prompt means moving the cursor.
	private scrollWithWheel(delta: number): TuiMouseEventResult | undefined {
		if (this.visualLineCount() <= this.renderedTextRows) return undefined;
		// Like arrow navigation: an edit after scrolling must not hit the old, possibly off-screen, selection.
		this.clearSelection();
		this.moveCursorByVisualLines(delta);
		return { handled: true };
	}

	private clearSelection(): void {
		this.selection = undefined;
		this.clearScreenSelection();
	}

	private clearScreenSelection(): void {
		// Pi exposes no public way to clear fullscreen selection; remove this when it does.
		(this.tui as unknown as { clearTextSelection?: () => void }).clearTextSelection?.();
		this.tui.requestRender();
	}

	private visualLines(width?: number) {
		// Use Pi's private visual layout until it exposes a public wrapped-line API.
		const editor = this as unknown as {
			getVisualLayout?(width: number): { rows: { logicalLine: number; startCol: number; length: number }[] };
			buildVisualLineMap?(width: number): { logicalLine: number; startCol: number; length: number }[];
			lastWidth: number;
		};
		const targetWidth = width ?? editor.lastWidth;
		return editor.getVisualLayout?.(targetWidth).rows ?? editor.buildVisualLineMap?.(targetWidth) ?? [];
	}

	private visualLineCount(): number {
		return this.visualLines().length;
	}

	private moveCursorByVisualLines(delta: number): void {
		const visualLines = this.visualLines();
		const cursor = this.getCursor();
		const current = Math.max(0, visualLines.findIndex(
			(visualLine, index) =>
				visualLine.logicalLine === cursor.line &&
				cursor.col >= visualLine.startCol &&
				(cursor.col < visualLine.startCol + visualLine.length ||
					visualLines[index + 1]?.logicalLine !== cursor.line),
		));
		// Clamped: Up on the first row would open Pi's prompt history and replace the text.
		const steps = Math.max(0, Math.min(visualLines.length - 1, current + Math.round(delta))) - current;
		for (let step = 0; step < Math.abs(steps); step++) super.handleInput(steps > 0 ? DOWN : UP);
	}

	// Selects from the press point to the cursor, including the character under it.
	private extendMouseSelection(): void {
		if (this.mouseAnchor === undefined) return;
		const text = this.getText();
		const focus = cursorToOffset(text, this.getCursor());
		this.mouseDragged = focus !== this.mouseAnchor;
		if (this.mouseDragged) {
			const end = nextGraphemeOffset(text, Math.max(this.mouseAnchor, focus));
			this.selection = focus > this.mouseAnchor
				? { anchor: this.mouseAnchor, focus: end }
				: { anchor: end, focus };
		} else {
			this.selection = undefined;
		}
	}

	// Captured drag: events keep coming when the pointer leaves the prompt, where they scroll it.
	private handleDragSelection(event: TuiMouseEvent): TuiMouseEventResult {
		if (event.type === "release") {
			this.finishDragSelection();
			return { handled: true };
		}
		if (event.type === "drag") {
			if (event.y < 1 || event.y > this.renderedTextRows) {
				// A fast drag can leave the prompt in one move: extend to the edge row now, or the
				// selection stays on the last row that happened to be inside it until autoscroll ticks.
				if (this.visualLineCount() <= this.renderedTextRows) {
					this.moveCursorByVisualLines(event.y < 1 ? -this.renderedTextRows : this.renderedTextRows);
					this.extendMouseSelection();
				}
				this.startAutoScroll(event.y < 1 ? -1 : 1);
			} else {
				this.stopAutoScroll();
				super.handleMouse({ ...event, type: "click" });
				this.extendMouseSelection();
			}
		}
		return { handled: true, capture: true };
	}

	private startAutoScroll(direction: 1 | -1): void {
		if (this.autoScroll?.direction === direction) return;
		this.stopAutoScroll();
		const timer = setInterval(() => {
			if (this.mouseAnchor === undefined) return this.stopAutoScroll();
			this.moveCursorByVisualLines(direction);
			this.extendMouseSelection();
			this.tui.requestRender();
		}, AUTOSCROLL_INTERVAL_MS);
		timer.unref();
		this.autoScroll = { direction, timer };
	}

	private stopAutoScroll(): void {
		if (this.autoScroll) clearInterval(this.autoScroll.timer);
		this.autoScroll = undefined;
	}

	private stopDragSelection(): void {
		this.stopAutoScroll();
		this.dragSelecting = false;
	}

	private finishDragSelection(): void {
		const range = this.selection && selectionRange(this.selection.anchor, this.selection.focus);
		this.stopDragSelection();
		this.mouseAnchor = undefined;
		this.mouseDragged = false;
		this.mouseWordSelected = false;
		if (!range || range.start === range.end) return;
		// Pi's clipboard path (with its "Copied!" flash) is private; replace when it is public.
		const pi = this.tui as unknown as {
			getCopyOnSelect?: () => boolean;
			copyTextToClipboard?: (text: string) => Promise<unknown>;
		};
		if (pi.getCopyOnSelect?.() === true) void pi.copyTextToClipboard?.(this.getText().slice(range.start, range.end));
	}

	render(width: number): string[] {
		let rendered = super.render(width);
		if (this.isShowingAutocomplete()) {
			this.selection = undefined;
			this.renderedTextRows = 0;
			this.renderedSegments = [];
			return rendered;
		}

		const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
		const paddingX = Math.min(this.getPaddingX(), maxPadding);
		const contentWidth = Math.max(1, width - paddingX * 2);
		const layoutWidth = Math.max(1, contentWidth - (paddingX ? 0 : 1));
		const segments: VisualSegment[] = [];
		const lines = this.getLines();
		const lineOffsets: number[] = [];
		let textOffset = 0;

		for (let line = 0; line < lines.length; line++) {
			lineOffsets[line] = textOffset;
			textOffset += (lines[line] ?? "").length + (line < lines.length - 1 ? 1 : 0);
		}

		const visualLines = this.visualLines(layoutWidth);
		for (let index = 0; index < visualLines.length; index++) {
			const visualLine = visualLines[index]!;
			const start = lineOffsets[visualLine.logicalLine] ?? 0;
			const line = lines[visualLine.logicalLine] ?? "";
			const endCol = visualLine.startCol + visualLine.length;
			segments.push({
				text: line.slice(visualLine.startCol, endCol),
				start: start + visualLine.startCol,
				end: start + endCol,
				line: visualLine.logicalLine,
				lineStart: visualLine.startCol,
				lineEnd: endCol,
				last: visualLines[index + 1]?.logicalLine !== visualLine.logicalLine,
			});
		}

		const cursor = this.getCursor();
		const cursorSegment = segments.findIndex(
			(segment) =>
				segment.line === cursor.line &&
				cursor.col >= segment.lineStart &&
				(cursor.col < segment.lineEnd || (segment.last && cursor.col === segment.lineEnd)),
		);
		const cursorMarker = this.focused ? CURSOR_MARKER : "\x1b[7m";
		const cursorRenderIndex = rendered.findIndex(
			(line, index) => index > 0 && index < rendered.length - 1 && line.includes(cursorMarker),
		);
		const renderedCursorRow = cursorRenderIndex - 1;
		const viewportStart =
			cursorSegment >= 0 && renderedCursorRow >= 0 ? cursorSegment - renderedCursorRow : 0;
		this.renderedTextRows = Math.max(0, rendered.length - 2);
		this.renderedSegments = segments.slice(
			Math.max(0, viewportStart),
			Math.max(0, viewportStart) + this.renderedTextRows,
		);

		// Pi paints fullscreen mouse selections itself. Its selection slicer can carry the
		// editor's inverse-video cursor into the padding, so hide that cursor while selecting.
		// Pi can also report a selection it never paints, so it must not suppress ours.
		if ((this.tui as TUI & { hasActiveSelection?: () => boolean }).hasActiveSelection?.()) {
			rendered = rendered.map((line) => line.replace(
				`${CURSOR_MARKER}\x1b[7m`, CURSOR_MARKER,
			));
		}
		if (!this.selection) return rendered;
		const range = selectionRange(this.selection.anchor, this.selection.focus);
		if (range.start === range.end) return rendered;

		// Pi turns its fake cursor markers into [7m/[27m after render; inside our reverse
		// span that [27m would close the highlight early, so drop them while selecting.
		rendered = rendered.map((line) =>
			line.replaceAll(FAKE_CURSOR_START, "").replaceAll(FAKE_CURSOR_END, ""));

		for (let row = 0; row < this.renderedSegments.length; row++) {
			const segment = this.renderedSegments[row]!;
			const localRange = selectionOnSegment(range, segment.start, segment.end);
			if (!localRange) continue;

			const startColumn = visibleWidth(segment.text.slice(0, localRange.start));
			const endColumn = visibleWidth(segment.text.slice(0, localRange.end));
			const start = paddingX + startColumn;
			const end = paddingX + endColumn;
			const line = rendered[row + 1]!;
			const selected = sliceByColumn(line, start, end - start, true);
			if (!selected) continue;

			const before = sliceByColumn(line, 0, start, true);
			let after = sliceByColumn(line, end, Math.max(0, width - end), true);
			// sliceByColumn repeats the codes before `end`, cursor marker included. Pi strips only the
			// first marker, and the copy it leaves makes some terminals hide the rest of the line.
			if (selected.includes(CURSOR_MARKER)) after = after.replace(CURSOR_MARKER, "");
			rendered[row + 1] =
				before +
				"\x1b[7m" +
				selected.replaceAll("\x1b[0m", "\x1b[7m") +
				"\x1b[0m" +
				after;
		}

		return rendered;
	}
}
