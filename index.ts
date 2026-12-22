import path from "node:path";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { installActivityStatus } from "./activity.ts";
import { installGlobalHistory, type GlobalHistoryEditor } from "./editor.ts";
import { HistoryStore } from "./history.ts";
import { installPromptSubmitScroll, type PromptSubmitScrollInstallation } from "./scroll.ts";
import { SelectionEditor } from "./selection.ts";

export const GLOBAL_HISTORY_PATH = path.join(getAgentDir(), "prompt-history.jsonl");

export default function betterPrompt(pi: ExtensionAPI): void {
	installActivityStatus(pi);
	const store = new HistoryStore(GLOBAL_HISTORY_PATH);
	let activeEditor: GlobalHistoryEditor | undefined;
	let submitScrollInstallation: PromptSubmitScrollInstallation | undefined;
	let currentContext: ExtensionContext | undefined;
	let prompts: string[] = [];

	async function record(input: string): Promise<void> {
		if (currentContext?.mode !== "tui") return;
		const normalized = input.trim();
		if (!normalized) return;
		if (prompts.at(-1) !== normalized) activeEditor?.addInteractive(normalized);
		try {
			prompts = await store.append(normalized);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			currentContext?.ui.notify(`Could not persist global prompt history: ${message}`, "warning");
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		currentContext = ctx;
		prompts = [];
		if (ctx.mode !== "tui") return;

		try {
			prompts = await store.load();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Could not load global prompt history: ${message}`, "warning");
		}
	});

	// Pi runs resources_discover after every extension's session_start handler.
	// Deferring composition until here lets conventional custom editors install
	// themselves first, regardless of package load order.
	pi.on("resources_discover", (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			submitScrollInstallation?.dispose();
			submitScrollInstallation = undefined;
			activeEditor?.dispose();
			activeEditor = undefined;
			const editor = new SelectionEditor(tui, theme, keybindings, {
				onCopyError: (error) => {
					const message = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(`Could not copy prompt selection: ${message}`, "warning");
				},
			});
			const installed = installGlobalHistory(editor, prompts, record);
			activeEditor = installed;
			submitScrollInstallation = installPromptSubmitScroll(installed.editor, tui);
			return installed.editor;
		});
	});

	pi.on("input", async (event) => {
		if (event.source !== "interactive") return { action: "continue" as const };
		await record(event.text);
		return { action: "continue" as const };
	});

	pi.on("user_bash", async (event) => {
		await record(`${event.excludeFromContext ? "!!" : "!"}${event.command}`);
	});

	pi.on("session_shutdown", () => {
		submitScrollInstallation?.dispose();
		submitScrollInstallation = undefined;
		activeEditor?.dispose();
		activeEditor = undefined;
		currentContext = undefined;
		prompts = [];
	});
}
