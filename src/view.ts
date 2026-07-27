import {
	ItemView,
	WorkspaceLeaf,
	FileSystemAdapter,
	Notice,
	setIcon,
	type ViewStateResult,
} from "obsidian";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";
import { randomUUID } from "crypto";
import type { IPty } from "node-pty";
import type ClaudeCodePlugin from "./main";
import { lucideIconId } from "./settings";

export const VIEW_TYPE_CLAUDE = "claude-code-terminal";

export class ClaudeTerminalView extends ItemView {
	private plugin: ClaudeCodePlugin;
	private term: Terminal | null = null;
	private fitAddon: FitAddon | null = null;
	private ptyProc: IPty | null = null;
	private resizeObserver: ResizeObserver | null = null;
	private headerIconEl: HTMLElement | null = null;
	private headerTitleEl: HTMLElement | null = null;
	/** Title claude sets via OSC (a summary of the session), or null. */
	private sessionTitle: string | null = null;
	/**
	 * Stable id for claude's `--session-id`/`--resume`, persisted in the leaf
	 * state so a restored tab resumes the same conversation. Null until the
	 * first auto-launch generates one (or a restore hydrates it). Whether we
	 * resume or create is decided from the transcript on disk, not a flag —
	 * see sessionTranscriptExists().
	 */
	private sessionId: string | null = null;
	/** node-pty module, required in onOpen; used by launchPty(). */
	private ptyModule: typeof import("node-pty") | null = null;
	/** Guards so the pty launches exactly once, only after both the terminal
	 *  is built (onOpen) and the persisted state has arrived (setState). */
	private launched = false;
	private stateReady = false;
	/** Process-wide sequence so concurrent sessions never collide on a
	 *  pasted-image filename (the timestamp alone is only 1s-resolution). */
	private static pasteSeq = 0;

	constructor(leaf: WorkspaceLeaf, plugin: ClaudeCodePlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_CLAUDE;
	}

	getDisplayText(): string {
		return this.sessionTitle ?? "Claude Code";
	}

	/** Persist the session identity into the saved workspace layout. */
	getState(): Record<string, unknown> {
		return {
			...super.getState(),
			sessionId: this.sessionId,
		};
	}

	/**
	 * Hydrate the session identity. This is Obsidian's channel for delivering
	 * a restored tab's saved state, and it can run either before or after
	 * onOpen — so the actual pty launch is gated on both completing (see
	 * maybeLaunch). Reading leaf.getViewState() in onOpen does NOT work: it
	 * returns the view's live (empty) state, not the state restored from disk.
	 */
	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		const s = (state ?? {}) as { sessionId?: string };
		if (s.sessionId) this.sessionId = s.sessionId;
		this.stateReady = true;
		await super.setState(state, result);
		this.maybeLaunch();
	}

	getIcon(): string {
		return lucideIconId(this.plugin.settings.icon);
	}

	/** Re-apply the configured icon to the header and the tab. */
	refreshIcon(): void {
		if (this.headerIconEl) {
			setIcon(this.headerIconEl, lucideIconId(this.plugin.settings.icon));
		}
		// Nudge Obsidian to re-read getIcon() for the tab header. Not in the
		// public typings, so call it defensively.
		(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
	}

	/** Update the tab and in-panel header to reflect the session title. */
	private setSessionTitle(title: string | null): void {
		if (title === this.sessionTitle) return;
		this.sessionTitle = title;
		const display = this.getDisplayText();
		if (this.headerTitleEl) this.headerTitleEl.setText(display);
		// Nudge Obsidian to re-read getDisplayText() for the tab header.
		(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
	}

	async onOpen(): Promise<void> {
		const settings = this.plugin.settings;
		const container = this.contentEl;
		container.empty();
		container.addClass("claude-terminal-host");

		const header = container.createDiv({ cls: "claude-terminal-header" });
		this.headerIconEl = header.createSpan({
			cls: "claude-terminal-header-icon",
		});
		setIcon(this.headerIconEl, lucideIconId(this.plugin.settings.icon));
		this.headerTitleEl = header.createSpan({
			cls: "claude-terminal-header-title",
			text: this.getDisplayText(),
		});

		// "+" opens another independent session as a sibling sidebar tab.
		const newBtn = header.createSpan({
			cls: "claude-terminal-header-action",
			attr: { "aria-label": "New Claude Code session" },
		});
		setIcon(newBtn, "plus");
		this.registerDomEvent(newBtn, "click", () => {
			void this.plugin.newSession();
		});

		// "×" closes this session (detaching the leaf kills its pty via onClose).
		const closeBtn = header.createSpan({
			cls: "claude-terminal-header-action",
			attr: { "aria-label": "Close this session" },
		});
		setIcon(closeBtn, "x");
		this.registerDomEvent(closeBtn, "click", () => {
			this.leaf.detach();
		});

		const termEl = container.createDiv({ cls: "claude-terminal" });

		this.term = new Terminal({
			fontSize: settings.fontSize,
			fontFamily:
				"Menlo, Monaco, 'Courier New', monospace",
			cursorBlink: true,
			allowProposedApi: true,
			theme: this.getThemeColors(),
		});
		this.fitAddon = new FitAddon();
		this.term.loadAddon(this.fitAddon);
		this.term.open(termEl);
		this.safeFit();

		// Re-sync terminal colors when the Obsidian theme changes.
		this.registerEvent(
			this.app.workspace.on("css-change", () => {
				if (this.term) {
					this.term.options.theme = this.getThemeColors();
				}
			}),
		);

		// node-pty is a native module loaded at runtime. A bare
		// require("node-pty") resolves against Electron's internals (not the
		// plugin folder), so we require it by absolute path. This can also fail
		// with an ABI error after an Electron upgrade — handle both gracefully.
		try {
			const pluginDir = this.plugin.getPluginDir();
			const nodePtyPath = pluginDir
				? path.join(pluginDir, "node_modules", "node-pty")
				: "node-pty";
			this.ptyModule = require(nodePtyPath);
		} catch (err) {
			this.showLoadError(err);
			return;
		}

		// Forward keystrokes to the pty once it exists. The pty itself is
		// spawned in launchPty(), after the persisted session identity has
		// arrived via setState (see maybeLaunch).
		this.term.onData((data) => this.ptyProc?.write(data));

		// claude sets the terminal title (OSC) to a summary of the session,
		// e.g. "✳ Summarize README in one sentence". Use it as the tab/header
		// title so multiple sessions are distinguishable. Strip the leading
		// status glyph (✳ idle, braille spinner frames while busy) so the tab
		// doesn't flicker as claude animates it.
		this.term.onTitleChange((raw) => {
			const cleaned = raw.replace(/^[\s✳⠀-⣿]+/u, "").trim();
			this.setSessionTitle(cleaned || null);
		});

		// macOS Cmd+Backspace should clear the line like a native input, but
		// xterm treats Cmd as Meta and emits nothing for it. Translate it to
		// Ctrl+U (kill line) ourselves — zsh binds Ctrl+U to kill-whole-line
		// and claude's prompt honors it too.
		this.term.attachCustomKeyEventHandler((e) => {
			if (
				e.type === "keydown" &&
				e.metaKey &&
				!e.ctrlKey &&
				!e.altKey &&
				e.key === "Backspace"
			) {
				this.ptyProc?.write("\x15");
				e.preventDefault();
				return false;
			}
			return true;
		});

		this.resizeObserver = new ResizeObserver(() => {
			this.safeFit();
			if (this.term && this.ptyProc) {
				try {
					this.ptyProc.resize(this.term.cols, this.term.rows);
				} catch {
					/* pty may have exited */
				}
			}
		});
		this.resizeObserver.observe(termEl);

		this.registerImageHandlers(termEl);

		this.term.focus();

		// The terminal is ready; launch once the session state has arrived too.
		this.maybeLaunch();
	}

	/**
	 * Spawn the pty exactly once, after both the terminal is built (onOpen)
	 * and the persisted session state has arrived (setState) — either order.
	 */
	private maybeLaunch(): void {
		if (this.launched || !this.stateReady || !this.term || !this.ptyModule) {
			return;
		}
		this.launched = true;
		this.launchPty();
	}

	/**
	 * Launch the shell/claude for this session. On auto-launch, exec claude
	 * directly via the login+interactive shell (-lic) so it inherits the
	 * user's PATH without the shell echoing a typed "claude" command, passing
	 * --resume for a restored session or --session-id for a fresh one.
	 * Otherwise open a plain interactive login shell.
	 */
	private launchPty(): void {
		const settings = this.plugin.settings;
		const pty = this.ptyModule;
		if (!pty || !this.term) return;

		let args: string[];
		if (settings.autoLaunch) {
			let cmd: string;
			if (this.sessionId && this.sessionTranscriptExists(this.sessionId)) {
				// claude already persisted this session — resume it. (Reusing
				// --session-id here would error with "already in use".)
				cmd = `${settings.claudeCommand} --resume ${this.sessionId}`;
			} else {
				// No saved transcript yet (new tab, or a never-used session
				// that claude never wrote): assign/keep a stable id and create
				// it. --session-id succeeds because the id isn't in use.
				if (!this.sessionId) this.sessionId = randomUUID();
				cmd = `${settings.claudeCommand} --session-id ${this.sessionId}`;
			}
			// Persist the id into the saved layout NOW, on every launch — not
			// just when we mint a fresh one. New sessions get their id from
			// setState() (via setViewState in newSession/activateView), so the
			// !this.sessionId branch above never fires for them; without this
			// explicit save the id lives only in memory, and a quit before
			// Obsidian's debounced auto-save flushes loses it — leaving a stale
			// older leaf to be restored instead. requestSaveLayout() is
			// debounced and idempotent, so calling it each launch is cheap.
			this.app.workspace.requestSaveLayout();
			args = ["-l", "-i", "-c", cmd];
		} else {
			args = ["-l"];
		}

		try {
			this.ptyProc = pty.spawn(settings.shell, args, {
				name: "xterm-256color",
				cwd: this.resolveCwd(),
				env: process.env as { [key: string]: string },
				cols: this.term.cols,
				rows: this.term.rows,
			});
		} catch (err) {
			this.showSpawnError(err);
			return;
		}

		this.ptyProc.onData((data) => this.term?.write(data));
		this.ptyProc.onExit(() => {
			this.term?.write("\r\n[process exited]\r\n");
		});
		try {
			this.ptyProc.resize(this.term.cols, this.term.rows);
		} catch {
			/* pty may have exited */
		}
	}

	/**
	 * Whether claude has a persisted transcript for this session id, i.e.
	 * `--resume` will find it. claude writes the transcript only after the
	 * first message, so a tab that was opened but never used has none — in
	 * which case we must create rather than resume. Transcripts live at
	 * ~/.claude/projects/<encoded-cwd>/<id>.jsonl; the id is globally unique,
	 * so we scan the project dirs rather than reconstruct the cwd encoding.
	 */
	private sessionTranscriptExists(id: string): boolean {
		const base = process.env.CLAUDE_CONFIG_DIR
			? process.env.CLAUDE_CONFIG_DIR
			: path.join(os.homedir(), ".claude");
		const projects = path.join(base, "projects");
		let dirs: string[];
		try {
			dirs = fs.readdirSync(projects);
		} catch {
			return false;
		}
		return dirs.some((d) =>
			fs.existsSync(path.join(projects, d, `${id}.jsonl`)),
		);
	}

	/**
	 * Let users drop or paste images (e.g. a receipt) into the terminal.
	 * Dropped files are referenced by their real path; pasted clipboard
	 * bitmaps (which have no backing file) are staged in the OS temp dir.
	 * The resulting path is written into Claude's prompt without submitting.
	 */
	private registerImageHandlers(termEl: HTMLElement): void {
		this.registerDomEvent(termEl, "dragover", (e) => {
			e.preventDefault();
		});

		this.registerDomEvent(termEl, "drop", (e) => {
			const files = e.dataTransfer?.files;
			if (!files || files.length === 0) return;
			e.preventDefault();
			e.stopPropagation();
			for (const file of Array.from(files)) {
				void this.injectFile(file);
			}
		});

		// Capture phase so we intercept image pastes before xterm; text
		// pastes are left untouched so normal pasting still works.
		this.registerDomEvent(
			termEl,
			"paste",
			(e) => {
				const items = e.clipboardData?.items;
				if (!items) return;
				const images = Array.from(items).filter(
					(it) =>
						it.kind === "file" &&
						it.type.startsWith("image/"),
				);
				if (images.length === 0) return;
				e.preventDefault();
				e.stopPropagation();
				for (const it of images) {
					const file = it.getAsFile();
					if (file) void this.injectFile(file);
				}
			},
			{ capture: true },
		);
	}

	private async injectFile(file: File): Promise<void> {
		if (!this.ptyProc) return;

		let filePath = "";
		try {
			// Electron removed File.path; webUtils.getPathForFile replaces it.
			const { webUtils } = require("electron");
			filePath = webUtils.getPathForFile(file) || "";
		} catch {
			/* not a real file (e.g. clipboard bitmap) */
		}

		if (!filePath) {
			try {
				filePath = await this.writeBlobToTemp(file);
			} catch {
				new Notice("Claude Code: couldn't save the pasted image.");
				return;
			}
		}

		this.injectPath(filePath);
	}

	private async writeBlobToTemp(blob: Blob): Promise<string> {
		const buf = Buffer.from(await blob.arrayBuffer());
		const ext = this.extForMime(blob.type);
		// Prefer a short, namespaced /tmp/claude dir on macOS/Linux; fall back
		// to the OS temp dir on Windows (no /tmp).
		const dir =
			process.platform === "win32"
				? path.join(os.tmpdir(), "claude")
				: "/tmp/claude";
		fs.mkdirSync(dir, { recursive: true });
		const seq = ClaudeTerminalView.pasteSeq++;
		const dest = path.join(dir, `paste-${this.timestamp()}-${seq}.${ext}`);
		fs.writeFileSync(dest, buf);
		return dest;
	}

	private injectPath(filePath: string): void {
		if (!this.ptyProc) return;
		// Single-quote paths containing whitespace so Claude reads them whole.
		const quoted = /\s/.test(filePath)
			? `'${filePath.replace(/'/g, "'\\''")}'`
			: filePath;
		this.ptyProc.write(quoted + " ");
		this.term?.focus();
		new Notice("Claude Code: image path inserted.");
	}

	private extForMime(mime: string): string {
		switch (mime) {
			case "image/jpeg":
				return "jpg";
			case "image/gif":
				return "gif";
			case "image/webp":
				return "webp";
			case "image/heic":
				return "heic";
			default:
				return "png";
		}
	}

	private timestamp(): string {
		const d = new Date();
		const p = (n: number) => String(n).padStart(2, "0");
		return (
			`${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
			`-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
		);
	}

	async onClose(): Promise<void> {
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		try {
			this.ptyProc?.kill();
		} catch {
			/* already gone */
		}
		this.ptyProc = null;
		this.term?.dispose();
		this.term = null;
		this.fitAddon = null;
		this.headerTitleEl = null;
		this.headerIconEl = null;
		this.ptyModule = null;
		this.launched = false;

		// Closing a session tab (e.g. Cmd+W) otherwise drops focus to the
		// editor; hop to another open session if one remains. Deferred so it
		// runs after Obsidian finishes its own post-close focus handling.
		window.setTimeout(() => this.plugin.focusAnotherSession(), 0);
	}

	/** Focus the terminal input so keystrokes go straight to Claude. */
	focusTerminal(): void {
		this.term?.focus();
	}

	private safeFit(): void {
		try {
			this.fitAddon?.fit();
		} catch {
			/* container not laid out yet */
		}
	}

	/** Map Obsidian's theme CSS variables onto an xterm color theme. */
	private getThemeColors(): {
		background: string;
		foreground: string;
		cursor: string;
		cursorAccent: string;
		selectionBackground: string;
	} {
		const styles = getComputedStyle(document.body);
		const read = (name: string, fallback: string): string =>
			styles.getPropertyValue(name).trim() || fallback;
		const background = read("--background-primary", "#1e1e1e");
		const foreground = read("--text-normal", "#dcddde");
		return {
			background,
			foreground,
			cursor: read("--text-accent", foreground),
			cursorAccent: background,
			selectionBackground: read(
				"--text-selection",
				"rgba(255, 255, 255, 0.2)",
			),
		};
	}

	private resolveCwd(): string {
		const adapter = this.app.vault.adapter;
		let base = "";
		if (adapter instanceof FileSystemAdapter) {
			base = adapter.getBasePath();
		}
		if (this.plugin.settings.startDir === "activeFile") {
			const file = this.app.workspace.getActiveFile();
			if (file && file.parent) {
				return path.join(base, file.parent.path);
			}
		}
		return base;
	}

	private showLoadError(err: unknown): void {
		const msg = err instanceof Error ? err.message : String(err);
		new Notice("Claude Code: failed to load node-pty.");

		// Replace the terminal with a recovery panel offering a one-click
		// rebuild. This is the expected path after an Obsidian/Electron upgrade
		// changes the native module ABI.
		this.term?.dispose();
		this.term = null;
		this.fitAddon = null;
		const container = this.contentEl;
		container.empty();

		const panel = container.createDiv({ cls: "claude-terminal-error" });
		panel.createEl("h3", { text: "Claude Code can't start" });
		panel.createEl("p", {
			text: "The node-pty terminal backend failed to load. This usually happens after an Obsidian update changes the Electron version. Rebuilding recompiles it for the current version.",
		});

		const button = panel.createEl("button", {
			text: "Rebuild node-pty",
			cls: "mod-cta",
		});
		button.addEventListener("click", () => {
			void this.plugin.rebuildNodePty();
		});

		panel.createEl("p", {
			cls: "claude-terminal-error-note",
			text: "Requires Xcode Command Line Tools. After it finishes, reopen this panel.",
		});

		const details = panel.createEl("pre", {
			cls: "claude-terminal-error-details",
		});
		details.setText(msg);
	}

	private showSpawnError(err: unknown): void {
		const msg = err instanceof Error ? err.message : String(err);
		new Notice("Claude Code: failed to start the terminal.");
		this.term?.write(
			"\r\n\x1b[31mFailed to start shell:\x1b[0m\r\n" +
				msg.replace(/\n/g, "\r\n") +
				"\r\n",
		);
	}
}
