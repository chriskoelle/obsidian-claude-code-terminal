import {
	Notice,
	Plugin,
	WorkspaceLeaf,
	FileSystemAdapter,
	setIcon,
} from "obsidian";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import * as path from "path";
import { ClaudeTerminalView, VIEW_TYPE_CLAUDE } from "./view";
import {
	ClaudeCodeSettings,
	ClaudeCodeSettingTab,
	DEFAULT_SETTINGS,
	lucideIconId,
} from "./settings";

export default class ClaudeCodePlugin extends Plugin {
	settings: ClaudeCodeSettings = DEFAULT_SETTINGS;
	private ribbonIconEl: HTMLElement | null = null;
	/** True while the plugin is unloading, so per-view onClose handlers don't
	 *  try to re-focus during the mass detach. */
	private unloading = false;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.registerView(
			VIEW_TYPE_CLAUDE,
			(leaf) => new ClaudeTerminalView(leaf, this),
		);

		this.ribbonIconEl = this.addRibbonIcon(
			lucideIconId(this.settings.icon),
			"Open Claude Code",
			() => {
				void this.activateView();
			},
		);

		this.addCommand({
			id: "open-claude-code-terminal",
			name: "Open Claude Code terminal",
			callback: () => {
				void this.activateView();
			},
		});

		this.addCommand({
			id: "new-claude-code-session",
			name: "New Claude Code session",
			// Gate on focus so a bound key (e.g. Cmd+T) only opens a session
			// when you're already in one — not while editing a note. Use the
			// ribbon, "Open Claude Code terminal", or the header "+" to open
			// the first session.
			checkCallback: (checking) => {
				if (!this.sessionHasFocus()) return false;
				if (!checking) void this.newSession();
				return true;
			},
		});

		this.addCommand({
			id: "next-claude-code-session",
			name: "Next Claude Code session",
			checkCallback: (checking) => {
				if (
					this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDE)
						.length < 2
				) {
					return false;
				}
				if (!checking) this.cycleSession(1);
				return true;
			},
		});

		this.addCommand({
			id: "previous-claude-code-session",
			name: "Previous Claude Code session",
			checkCallback: (checking) => {
				if (
					this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDE)
						.length < 2
				) {
					return false;
				}
				if (!checking) this.cycleSession(-1);
				return true;
			},
		});

		this.addCommand({
			id: "rebuild-claude-code-node-pty",
			name: "Rebuild Claude Code terminal (node-pty)",
			callback: () => {
				void this.rebuildNodePty();
			},
		});

		this.addSettingTab(new ClaudeCodeSettingTab(this.app, this));
	}

	/** Apply the configured icon to the ribbon and any open panels live. */
	applyIcon(): void {
		if (this.ribbonIconEl) {
			setIcon(this.ribbonIconEl, lucideIconId(this.settings.icon));
		}
		for (const leaf of this.app.workspace.getLeavesOfType(
			VIEW_TYPE_CLAUDE,
		)) {
			if (leaf.view instanceof ClaudeTerminalView) {
				leaf.view.refreshIcon();
			}
		}
	}

	/** Absolute path to this plugin's folder inside the vault. */
	getPluginDir(): string | null {
		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) return null;
		if (!this.manifest.dir) return null;
		return path.join(adapter.getBasePath(), this.manifest.dir);
	}

	/**
	 * Recompile node-pty against the running Electron ABI. Needed after an
	 * Obsidian update bumps Electron to a version with a different ABI. Uses
	 * child_process so it works even when node-pty itself cannot load.
	 */
	private rebuilding = false;

	async rebuildNodePty(): Promise<void> {
		if (this.rebuilding) {
			new Notice("Claude Code: rebuild already in progress…");
			return;
		}
		const pluginDir = this.getPluginDir();
		if (!pluginDir) {
			new Notice("Claude Code: could not locate the plugin folder.");
			return;
		}
		const bin = path.join(
			pluginDir,
			"node_modules",
			".bin",
			"electron-rebuild",
		);
		const electronVersion = process.versions.electron;
		if (!electronVersion) {
			new Notice(
				"Claude Code: could not determine the Electron version.",
			);
			return;
		}

		this.rebuilding = true;
		new Notice(
			`Claude Code: rebuilding node-pty for Electron ${electronVersion}…`,
		);

		await new Promise<void>((resolve) => {
			const child = spawn(
				bin,
				["-v", electronVersion, "-w", "node-pty"],
				{ cwd: pluginDir, shell: process.platform === "win32" },
			);

			child.stdout.on("data", (d) => console.log(`[node-pty] ${d}`));
			child.stderr.on("data", (d) => console.error(`[node-pty] ${d}`));

			child.on("error", (err) => {
				this.rebuilding = false;
				new Notice(
					`Claude Code: rebuild failed to start — ${err.message}. Is the dev toolchain (Xcode CLT) installed?`,
				);
				resolve();
			});

			child.on("close", (code) => {
				this.rebuilding = false;
				if (code === 0) {
					new Notice(
						"Claude Code: node-pty rebuilt. Reopen the terminal panel.",
					);
				} else {
					new Notice(
						`Claude Code: rebuild failed (exit ${code}). See the developer console; ensure Xcode Command Line Tools are installed.`,
					);
				}
				resolve();
			});
		});
	}

	async onunload(): Promise<void> {
		this.unloading = true;
		this.app.workspace.detachLeavesOfType(VIEW_TYPE_CLAUDE);
	}

	/**
	 * After a session tab closes (e.g. Cmd+W), keep focus in the terminal by
	 * moving to another open Claude session instead of letting Obsidian drop
	 * focus to the editor. No-op if none remain or the plugin is unloading.
	 */
	focusAnotherSession(): void {
		if (this.unloading) return;
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDE);
		if (leaves.length === 0) return;
		const target = leaves[leaves.length - 1];
		void this.app.workspace.revealLeaf(target);
		if (target.view instanceof ClaudeTerminalView) {
			target.view.focusTerminal();
		}
	}

	async activateView(): Promise<void> {
		const { workspace } = this.app;

		let leaf: WorkspaceLeaf | null;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_CLAUDE);
		if (existing.length > 0) {
			leaf = existing[0];
		} else {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({
				type: VIEW_TYPE_CLAUDE,
				active: true,
				state: { sessionId: randomUUID(), sessionCreated: false },
			});
		}

		workspace.revealLeaf(leaf);
		if (leaf.view instanceof ClaudeTerminalView) {
			leaf.view.focusTerminal();
		}
	}

	/**
	 * Open an additional, independent Claude session. Unlike activateView()
	 * (which reveals/reuses the existing panel), this always creates a new
	 * leaf in the right sidebar — Obsidian stacks it as a sibling tab, and
	 * each ClaudeTerminalView spawns its own pty.
	 */
	async newSession(): Promise<void> {
		const { workspace } = this.app;
		const leaf = workspace.getRightLeaf(true);
		if (!leaf) return;
		await leaf.setViewState({
			type: VIEW_TYPE_CLAUDE,
			active: true,
			state: { sessionId: randomUUID(), sessionCreated: false },
		});
		workspace.revealLeaf(leaf);
		if (leaf.view instanceof ClaudeTerminalView) {
			leaf.view.focusTerminal();
		}
	}

	/**
	 * Move focus to the next (delta +1) or previous (delta -1) Claude session,
	 * wrapping around. Starts from whichever session currently holds keyboard
	 * focus; the terminal owns focus (xterm's textarea) rather than the leaf,
	 * so we locate the active session by which view contains the focused
	 * element rather than relying on workspace.activeLeaf.
	 */
	/**
	 * Index of the Claude session that currently holds keyboard focus, or -1.
	 * Focus lives in xterm's textarea (a descendant of the view), so we test
	 * containment of document.activeElement rather than workspace.activeLeaf.
	 */
	private focusedSessionIndex(leaves: WorkspaceLeaf[]): number {
		return leaves.findIndex(
			(leaf) =>
				leaf.view instanceof ClaudeTerminalView &&
				leaf.view.containerEl.contains(document.activeElement),
		);
	}

	/** True when keyboard focus is currently inside a Claude session. */
	sessionHasFocus(): boolean {
		return (
			this.focusedSessionIndex(
				this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDE),
			) !== -1
		);
	}

	private cycleSession(delta: number): void {
		const { workspace } = this.app;
		const leaves = workspace.getLeavesOfType(VIEW_TYPE_CLAUDE);
		if (leaves.length < 2) return;

		let current = this.focusedSessionIndex(leaves);
		if (current === -1) current = 0;

		const next = (current + delta + leaves.length) % leaves.length;
		const target = leaves[next];
		void workspace.revealLeaf(target);
		if (target.view instanceof ClaudeTerminalView) {
			target.view.focusTerminal();
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData(),
		);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}
