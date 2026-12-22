import assert from "node:assert/strict";
import test from "node:test";
import type { EditorComponent } from "@earendil-works/pi-tui";
import {
	installPromptSelection,
	type EditorConstructor,
	type SelectionDependencies,
} from "./selection.ts";
import { installPromptMouse, setActiveMouseEditor } from "./mouse.ts";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const CURSOR_MARKER = "\x1b_pi:c\x07";

/** Mirrors Pi 1.10+: layout comes from getVisualLayout(width).rows, no buildVisualLineMap. */
class NewApiEditor implements EditorComponent {
	state = { lines: [""], cursorLine: 0, cursorCol: 0 };
	lastWidth = 80;
	scrollOffset = 0;
	paddingX = 0;
	lastAction: unknown = null;
	preferredVisualCol: unknown = null;
	snappedFromCursorCol: unknown = null;
	pastes = new Map<number, string>();
	pasteCounter = 0;
	historyIndex = -1;
	historyDraft: unknown = null;
	undoStack: Array<{
		state: { lines: string[]; cursorLine: number; cursorCol: number };
		pastes: Map<number, string>;
		pasteCounter: number;
	}> = [];
	changes: string[] = [];
	handled: string[] = [];
	renders = 0;
	tui = { requestRender: () => { this.renders++; } };
	onSubmit?: (text: string) => void;
	onChange = (text: string) => { this.changes.push(text); };

	getText(): string { return this.state.lines.join("\n"); }
	setText(text: string): void {
		this.state.lines = text.split("\n");
		this.state.cursorLine = this.state.lines.length - 1;
		this.state.cursorCol = this.state.lines.at(-1)?.length ?? 0;
	}
	handleInput(data: string): void {
		if (data === "left") return this.moveCursor(0, -1);
		if (data === "right") return this.moveCursor(0, 1);
		if (data.length === 1 && data.charCodeAt(0) >= 32) {
			this.pushUndoSnapshot();
			const line = this.state.lines[this.state.cursorLine] ?? "";
			this.state.lines[this.state.cursorLine] =
				line.slice(0, this.state.cursorCol) + data + line.slice(this.state.cursorCol);
			this.state.cursorCol += data.length;
			this.onChange(this.getText());
			return;
		}
		this.handled.push(data);
	}
	render(width: number): string[] {
		this.lastWidth = width;
		const lines = ["─".repeat(width), ...this.state.lines, "─".repeat(width)];
		if (this.state.lines.length === 1) {
			const line = this.state.lines[0] ?? "";
			lines[1] = `${line.slice(0, this.state.cursorCol)}${CURSOR_MARKER}${line.slice(this.state.cursorCol)}`;
		}
		return lines;
	}
	invalidate(): void {}
	getVisualLayout() {
		return {
			rows: this.state.lines.map((line, logicalLine) => ({
				logicalLine,
				startCol: 0,
				length: line.length,
			})),
		};
	}
	moveCursor(deltaLine: number, deltaCol: number): void {
		if (deltaLine) this.state.cursorLine = Math.max(0, Math.min(this.state.lines.length - 1, this.state.cursorLine + deltaLine));
		const line = this.state.lines[this.state.cursorLine] ?? "";
		if (deltaCol < 0 && this.state.cursorCol > 0) {
			this.state.cursorCol -= [...segmenter.segment(line.slice(0, this.state.cursorCol))].at(-1)?.segment.length ?? 1;
		} else if (deltaCol > 0 && this.state.cursorCol < line.length) {
			this.state.cursorCol += [...segmenter.segment(line.slice(this.state.cursorCol))][0]?.segment.length ?? 1;
		}
		this.state.cursorCol = Math.min(this.state.cursorCol, line.length);
	}
	moveToLineStart(): void { this.state.cursorCol = 0; }
	moveToLineEnd(): void { this.state.cursorCol = (this.state.lines[this.state.cursorLine] ?? "").length; }
	pushUndoSnapshot(): void {
		this.undoStack.push(structuredClone({ state: this.state, pastes: this.pastes, pasteCounter: this.pasteCounter }));
	}
	undo(): void {
		const value = this.undoStack.pop();
		if (!value) return;
		this.state = value.state;
		this.pastes = value.pastes;
		this.pasteCounter = value.pasteCounter;
		this.onChange(this.getText());
	}
	cancelAutocomplete(): void {}
	exitHistoryBrowsing(): void {}
	expandPasteMarkers(text: string): string { return text; }
	segment(text: string): Iterable<Intl.SegmentData> { return segmenter.segment(text); }
}

const ACTIONS: Record<string, string> = {
	copy: "tui.input.copy",
	backspace: "tui.editor.deleteCharBackward",
};

function dependencies(copied: string[]): SelectionDependencies {
	return {
		baseEditor: NewApiEditor as unknown as EditorConstructor,
		matchesKey: (data, key) => data === key,
		matchesAction: (data, action) => ACTIONS[data] === action,
		decodePrintable: (data) => data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined,
		visibleWidth: (text) => text.replace(/\x1b\[[0-9;]*m/g, "").length,
		sliceByColumn: (text, start, width) => text.slice(start, start + width),
		copyText: async (text) => { copied.push(text); },
		onCopyError: () => undefined,
	};
}

test("selection supports the Pi 1.10+ getVisualLayout editor API", async () => {
	const copied: string[] = [];
	const editor = new NewApiEditor();
	editor.setText("hello");
	const installed = installPromptSelection(editor, dependencies(copied));
	assert.equal(installed.supported, true);

	const rendered = editor.render(20);
	editor.handleInput("shift+left");
	editor.handleInput("shift+left");
	const highlighted = editor.render(20);
	assert.match(highlighted[1]!, /\x1b\[7m/);
	assert.doesNotMatch(rendered[1]!, /\x1b\[7m/);

	editor.handleInput("copy");
	await Promise.resolve();
	assert.deepEqual(copied, ["lo"]);

	editor.handleInput("backspace");
	assert.equal(editor.getText(), "hel");
	editor.undo();
	assert.equal(editor.getText(), "hello");
	installed.dispose();
});

test("mouse click-to-caret supports the Pi 1.10+ getVisualLayout editor API", () => {
	const editor = new NewApiEditor();
	editor.setText("abcdef");
	editor.render(20);
	const handled: unknown[] = [];
	const prototype = { handleSelectionMouseEvent(event: unknown) { handled.push(event); } };
	const box = {
		component: { children: [editor] },
		rect: { x: 5, y: 10, width: 20, height: 6 },
		clip: { x: 5, y: 10, width: 20, height: 6 },
		children: [],
		lines: undefined as readonly string[] | undefined,
	};
	const receiver = Object.assign(Object.create(prototype) as typeof prototype, {
		currentLayout: {
			root: {
				component: {},
				rect: { x: 0, y: 0, width: 80, height: 30 },
				clip: { x: 0, y: 0, width: 80, height: 30 },
				children: [box],
			},
		},
		terminal: { rows: 30 },
		hasOverlay: (): boolean => false,
	});
	const tuiReference = new Proxy({} as typeof receiver, {
		get: (_target, property) => {
			const value = Reflect.get(receiver, property, receiver);
			return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, receiver, args) : value;
		},
		set: (_target, property, value) => Reflect.set(receiver, property, value, receiver),
		getPrototypeOf: () => Reflect.getPrototypeOf(receiver),
	});
	setActiveMouseEditor({ component: editor, clearSelection() {} });
	const installed = installPromptMouse(tuiReference, {
		cursorMarker: CURSOR_MARKER,
		visibleWidth: (text) => [...text].length,
	});

	receiver.handleSelectionMouseEvent({ button: 0, x: 9, y: 11, release: false });
	assert.deepEqual({ line: editor.state.cursorLine, col: editor.state.cursorCol }, { line: 0, col: 4 });
	assert.equal(handled.length, 1);

	installed.dispose();
	setActiveMouseEditor(undefined);
});
