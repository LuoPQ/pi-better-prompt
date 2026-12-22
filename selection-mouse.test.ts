import assert from "node:assert/strict";
import test from "node:test";
import type { EditorComponent, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	installPromptSelection,
	type EditorConstructor,
	type SelectionDependencies,
} from "./selection.ts";

const ARROWS: Record<string, [number, number]> = {
	"\x1b[D": [0, -1],
	"\x1b[C": [0, 1],
	"\x1b[A": [-1, 0],
	"\x1b[B": [1, 0],
};

class MouseEditor implements EditorComponent {
	state = { lines: [""], cursorLine: 0, cursorCol: 0 };
	focused = true;
	lastWidth = 20;
	scrollOffset = 0;
	paddingX = 0;
	lastAction: unknown = null;
	preferredVisualCol: unknown = null;
	snappedFromCursorCol: unknown = null;
	pastes = new Map<number, string>();
	pasteCounter = 0;
	undoStack: Array<{
		state: { lines: string[]; cursorLine: number; cursorCol: number };
		pastes: Map<number, string>;
		pasteCounter: number;
	}> = [];
	renders = 0;
	maxVisibleRows = 24;
	copied: string[] = [];
	copyOnSelect = true;
	screenSelectionCleared = 0;
	autocomplete = false;
	delegatedMouse: TuiMouseEvent[] = [];
	tui = {
		mode: "fullscreen",
		requestRender: () => { this.renders++; },
		setFocus: () => undefined,
		clearTextSelection: () => { this.screenSelectionCleared++; },
		getCopyOnSelect: () => this.copyOnSelect,
		copyTextToClipboard: async (text: string) => { this.copied.push(text); return true; },
	};
	onSubmit?: (text: string) => void;
	onChange?: (text: string) => void;

	getText(): string { return this.state.lines.join("\n"); }
	setText(text: string): void {
		this.state.lines = text.split("\n");
		this.state.cursorLine = this.state.lines.length - 1;
		this.state.cursorCol = this.state.lines.at(-1)?.length ?? 0;
	}
	getLines(): string[] { return [...this.state.lines]; }
	getCursor() { return { line: this.state.cursorLine, col: this.state.cursorCol }; }
	getPaddingX(): number { return this.paddingX; }
	isShowingAutocomplete(): boolean { return this.autocomplete; }
	expandPasteMarkers(text: string): string { return text; }
	cancelAutocomplete(): void { this.autocomplete = false; }
	exitHistoryBrowsing(): void {}
	invalidate(): void {}

	handleInput(data: string): void {
		const delta = ARROWS[data];
		if (delta) return this.moveCursor(delta[0], delta[1]);
		if (data === "\x7f") {
			this.pushUndoSnapshot();
			const line = this.state.lines[this.state.cursorLine] ?? "";
			if (this.state.cursorCol === 0) return;
			this.state.lines[this.state.cursorLine] =
				line.slice(0, this.state.cursorCol - 1) + line.slice(this.state.cursorCol);
			this.state.cursorCol--;
			this.onChange?.(this.getText());
			return;
		}
		if (data.length === 1 && data.charCodeAt(0) >= 32) {
			this.pushUndoSnapshot();
			const line = this.state.lines[this.state.cursorLine] ?? "";
			this.state.lines[this.state.cursorLine] =
				line.slice(0, this.state.cursorCol) + data + line.slice(this.state.cursorCol);
			this.state.cursorCol++;
			this.onChange?.(this.getText());
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click") {
			this.delegatedMouse.push(event);
			return undefined;
		}
		const line = this.state.lines[this.state.cursorLine] ?? "";
		this.state.cursorCol = Math.max(0, Math.min(line.length, event.x - this.paddingX));
		return { handled: true, focus: true };
	}

	render(width: number): string[] {
		this.lastWidth = width;
		const rows = this.state.lines.slice(0, this.maxVisibleRows);
		return ["─".repeat(width), ...rows, "─".repeat(width)];
	}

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
		if (deltaLine) {
			this.state.cursorLine = Math.max(
				0,
				Math.min(this.state.lines.length - 1, this.state.cursorLine + deltaLine),
			);
		}
		const line = this.state.lines[this.state.cursorLine] ?? "";
		if (deltaCol < 0 && this.state.cursorCol > 0) this.state.cursorCol--;
		else if (deltaCol > 0 && this.state.cursorCol < line.length) this.state.cursorCol++;
		const nextLine = this.state.lines[this.state.cursorLine] ?? "";
		this.state.cursorCol = Math.max(0, Math.min(this.state.cursorCol, nextLine.length));
	}
	moveToLineStart(): void { this.state.cursorCol = 0; }
	moveToLineEnd(): void { this.state.cursorCol = (this.state.lines[this.state.cursorLine] ?? "").length; }
	pushUndoSnapshot(): void {
		this.undoStack.push(structuredClone({ state: this.state, pastes: this.pastes, pasteCounter: this.pasteCounter }));
	}
	undo(): void {
		const snapshot = this.undoStack.pop();
		if (!snapshot) return;
		this.state = snapshot.state;
		this.pastes = snapshot.pastes;
		this.pasteCounter = snapshot.pasteCounter;
		this.onChange?.(this.getText());
	}
}

const ACTIONS: Record<string, string> = {
	copy: "tui.input.copy",
	"\x7f": "tui.editor.deleteCharBackward",
	"\x1b[D": "tui.editor.cursorLeft",
	"\x1b[C": "tui.editor.cursorRight",
	"\x1b[A": "tui.editor.cursorUp",
	"\x1b[B": "tui.editor.cursorDown",
};

function dependencies(): SelectionDependencies {
	return {
		baseEditor: MouseEditor as unknown as EditorConstructor,
		matchesKey: (data, key) => data === key,
		matchesAction: (data, action) => ACTIONS[data] === action,
		decodePrintable: (data) => data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined,
		visibleWidth: (text) => text.replace(/\x1b\[[0-9;]*m/g, "").length,
		sliceByColumn: (text, start, width) => text.slice(start, start + width),
		copyText: async () => undefined,
		onCopyError: () => undefined,
	};
}

function mouse(
	type: TuiMouseEvent["type"],
	x: number,
	y: number,
	button: TuiMouseEvent["button"] = "left",
	wheelDelta?: number,
): TuiMouseEvent {
	return {
		type,
		button,
		x,
		y,
		screenX: x,
		screenY: y,
		width: 20,
		height: 24,
		shift: false,
		alt: false,
		ctrl: false,
		...(wheelDelta === undefined ? {} : { wheelDelta }),
	};
}

function setup(text: string, mode: "fullscreen" | "regular" = "fullscreen") {
	const editor = new MouseEditor();
	editor.setText(text);
	editor.tui.mode = mode;
	const installed = installPromptSelection(editor, dependencies());
	editor.render(20);
	return { editor, installed };
}

test("fullscreen drag selects prompt text, copies on release, and Backspace removes it", async () => {
	const { editor, installed } = setup("abcdef");
	assert.equal(editor.handleMouse(mouse("press", 1, 1)), undefined);
	assert.deepEqual(editor.handleMouse(mouse("drag", 4, 1)), { handled: true, capture: true });
	assert.deepEqual(editor.handleMouse(mouse("release", 4, 1)), { handled: true });
	assert.deepEqual(editor.copied, ["bcde"]);
	assert.ok(editor.screenSelectionCleared > 0);
	assert.match(editor.render(20)[1]!, /\x1b\[7mbcde\x1b\[27m/);

	editor.handleInput("\x7f");
	assert.equal(editor.getText(), "af");
	assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
	installed.dispose();
});

test("drag copies nothing when copy-on-select is off", () => {
	const { editor, installed } = setup("abcdef");
	editor.copyOnSelect = false;
	editor.handleMouse(mouse("press", 1, 1));
	editor.handleMouse(mouse("drag", 4, 1));
	editor.handleMouse(mouse("release", 4, 1));
	assert.deepEqual(editor.copied, []);
	editor.handleInput("\x7f");
	assert.equal(editor.getText(), "af");
	installed.dispose();
});

test("double-click selects a word and typing replaces it", () => {
	const { editor, installed } = setup("hello world");
	editor.handleMouse(mouse("press", 0, 1));
	editor.handleMouse(mouse("release", 0, 1));
	editor.handleMouse(mouse("press", 0, 1));
	assert.match(editor.render(20)[1]!, /\x1b\[7mhello\x1b\[27m/);
	editor.handleInput("Z");
	assert.equal(editor.getText(), "Z world");
	installed.dispose();
});

test("fullscreen wheel scrolls a prompt that overflows and stops at its edges", () => {
	const { editor, installed } = setup("l1\nl2\nl3\nl4\nl5");
	editor.maxVisibleRows = 3;
	editor.render(20);
	editor.state.cursorLine = 2;
	editor.state.cursorCol = 0;
	assert.deepEqual(editor.handleMouse(mouse("wheel", 0, 1, "none", 1)), { handled: true });
	assert.equal(editor.state.cursorLine, 3);
	assert.deepEqual(editor.handleMouse(mouse("wheel", 0, 1, "none", 10)), { handled: true });
	assert.equal(editor.state.cursorLine, 4);
	assert.deepEqual(editor.handleMouse(mouse("wheel", 0, 1, "none", -10)), { handled: true });
	assert.equal(editor.state.cursorLine, 0);
	installed.dispose();
});

test("wheel is delegated to Pi when the prompt fits", () => {
	const { editor, installed } = setup("short");
	editor.maxVisibleRows = 5;
	editor.render(20);
	assert.equal(editor.handleMouse(mouse("wheel", 0, 1, "none", 1)), undefined);
	assert.equal(editor.delegatedMouse.length, 1);
	installed.dispose();
});

test("regular mode and non-left presses are delegated to Pi", () => {
	const regular = setup("abcdef", "regular");
	assert.deepEqual(regular.editor.handleMouse(mouse("click", 1, 1)), { handled: true, focus: true });
	assert.equal(regular.editor.getCursor().col, 1);
	regular.installed.dispose();

	const fullscreen = setup("abcdef");
	assert.equal(fullscreen.editor.handleMouse(mouse("press", 1, 1, "right")), undefined);
	assert.equal(fullscreen.editor.delegatedMouse.length, 1);
	assert.equal(fullscreen.editor.getText(), "abcdef");
	fullscreen.installed.dispose();
});

test("typing replaces a keyboard selection while plain arrow navigation clears it", () => {
	const { editor, installed } = setup("hello");
	editor.handleInput("shift+left");
	editor.handleInput("shift+left");
	assert.match(editor.render(20)[1]!, /\x1b\[7mlo\x1b\[27m/);
	editor.handleInput("\x1b[D");
	assert.doesNotMatch(editor.render(20)[1]!, /\x1b\[7m/);
	assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });
	editor.handleInput("shift+left");
	editor.handleInput("Z");
	assert.equal(editor.getText(), "heZlo");
	installed.dispose();
});
