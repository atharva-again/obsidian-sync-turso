import { Notice, Plugin, TFile } from 'obsidian';
import { AttachmentSync } from './attachment-sync';
import { loadSettings, type ObsidianSyncTursoSettings, saveSettings } from './settings';
import { TursoSyncSettingTab } from './settings-tab';
import { SyncEngine } from './sync-engine';
import { TursoClient } from './turso-client';

type PendingFileAction = {
	action: 'create' | 'update' | 'delete';
	file?: TFile;
};

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error';

export default class TursoSyncPlugin extends Plugin {
	statusBarItemEl!: HTMLElement;
	settings!: ObsidianSyncTursoSettings;
	private isOnline = navigator.onLine;
	private syncStatus: SyncStatus = navigator.onLine ? 'idle' : 'offline';
	private readonly tursoClient = new TursoClient();
	private readonly syncEngine = new SyncEngine(this.tursoClient);
	private attachmentSync: AttachmentSync | null = null;
	private readonly pendingFileActions = new Map<string, PendingFileAction>();
	private readonly pendingRenames = new Map<string, string>();
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly debounceMs = 300;

	async onload() {
		console.log('Loading Turso Sync plugin');

		this.settings = await loadSettings(this);
		if (this.settings.databaseUrl) {
			this.tursoClient.connect({
				localDbPath: `${this.manifest.dir}/turso-local.db`,
				syncUrl: this.settings.databaseUrl,
				authToken: this.settings.apiToken || undefined,
				syncIntervalSeconds: Math.max(1, this.settings.syncInterval) * 60,
			});

			await this.reconcileOnStartup();

			this.attachmentSync = new AttachmentSync(this.tursoClient);
			this.attachmentSync.registerVaultAttachmentWatchers(this);
		}

		this.statusBarItemEl = this.addStatusBarItem();
		this.statusBarItemEl.addClass('turso-sync-status-bar');
		this.statusBarItemEl.onClickEvent(() => {
			if (this.syncStatus !== 'syncing') {
				void this.manualSync();
			}
		});
		this.updateStatusBar();

		window.addEventListener('online', this.onOnline);
		window.addEventListener('offline', this.onOffline);

		this.addSettingTab(new TursoSyncSettingTab(this.app, this));

		this.registerEvent(
			this.app.vault.on('create', (file) => {
				if (!(file instanceof TFile) || !this.isNoteFile(file)) {
					return;
				}

				this.recordFileAction(file.path, 'create', file);
				this.scheduleFlush();
			}),
		);

		this.registerEvent(
			this.app.vault.on('modify', (file) => {
				if (!(file instanceof TFile) || !this.isNoteFile(file)) {
					return;
				}

				this.recordFileAction(file.path, 'update', file);
				this.scheduleFlush();
			}),
		);

		this.registerEvent(
			this.app.vault.on('delete', (file) => {
				if (!this.isNotePath(file.path)) {
					return;
				}

				this.pendingRenames.delete(file.path);
				for (const [oldPath, newPath] of this.pendingRenames.entries()) {
					if (newPath === file.path) {
						this.pendingRenames.delete(oldPath);
					}
				}

				this.recordFileAction(file.path, 'delete');
				this.scheduleFlush();
			}),
		);

		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				const oldIsNote = this.isNotePath(oldPath);
				const newIsNote = this.isNotePath(file.path);

				if (oldIsNote && newIsNote) {
					this.recordRename(oldPath, file.path);
					this.scheduleFlush();
					return;
				}

				if (oldIsNote && !newIsNote) {
					this.recordFileAction(oldPath, 'delete');
					this.scheduleFlush();
					return;
				}

				if (!oldIsNote && newIsNote && file instanceof TFile) {
					this.recordFileAction(file.path, 'create', file);
					this.scheduleFlush();
				}
			}),
		);
	}

	async onunload() {
		console.log('Unloading Turso Sync plugin');
		window.removeEventListener('online', this.onOnline);
		window.removeEventListener('offline', this.onOffline);
		this.clearFlushTimer();
		this.pendingFileActions.clear();
		this.pendingRenames.clear();
		this.tursoClient.close();
	}

	async saveSettings() {
		await saveSettings(this, this.settings);
	}

	private isNoteFile(file: TFile): boolean {
		return file.extension.toLowerCase() === 'md';
	}

	private isNotePath(path: string): boolean {
		return path.toLowerCase().endsWith('.md');
	}

	private recordRename(oldPath: string, newPath: string): void {
		if (oldPath === newPath) {
			return;
		}

		const movedAction = this.pendingFileActions.get(oldPath);
		if (movedAction) {
			this.pendingFileActions.delete(oldPath);
			this.pendingFileActions.set(newPath, movedAction);
		}

		for (const [source, destination] of this.pendingRenames.entries()) {
			if (destination === oldPath) {
				this.pendingRenames.set(source, newPath);
				return;
			}
		}

		this.pendingRenames.set(oldPath, newPath);
	}

	private recordFileAction(path: string, action: PendingFileAction['action'], file?: TFile): void {
		const existing = this.pendingFileActions.get(path);

		if (!existing) {
			this.pendingFileActions.set(path, { action, file });
			return;
		}

		if (existing.action === 'create' && action === 'update') {
			this.pendingFileActions.set(path, { action: 'create', file: file ?? existing.file });
			return;
		}

		if (existing.action === 'create' && action === 'delete') {
			this.pendingFileActions.delete(path);
			return;
		}

		if (existing.action === 'update' && action === 'delete') {
			this.pendingFileActions.set(path, { action: 'delete' });
			return;
		}

		if (existing.action === 'delete' && action !== 'delete') {
			this.pendingFileActions.set(path, { action: 'create', file });
			return;
		}

		this.pendingFileActions.set(path, {
			action: existing.action === 'create' ? 'create' : action,
			file: file ?? existing.file,
		});
	}

	private scheduleFlush(): void {
		this.clearFlushTimer();
		this.flushTimer = setTimeout(() => {
			void this.flushPendingChanges();
		}, this.debounceMs);
	}

	private clearFlushTimer(): void {
		if (!this.flushTimer) {
			return;
		}

		clearTimeout(this.flushTimer);
		this.flushTimer = null;
	}

	private async flushPendingChanges(): Promise<void> {
		if (!this.isOnline) {
			console.log('[Turso Sync] Offline, skipping sync flush');
			return;
		}

		this.flushTimer = null;

		const renames = [...this.pendingRenames.entries()];
		const fileActions = [...this.pendingFileActions.entries()];

		if (renames.length === 0 && fileActions.length === 0) {
			return;
		}

		this.setSyncStatus('syncing');

		this.pendingRenames.clear();
		this.pendingFileActions.clear();

		let hasError = false;

		for (const [oldPath, newPath] of renames) {
			try {
				await this.syncEngine.renameNote(oldPath, newPath);
			} catch (error) {
				console.error('[Turso Sync] Failed to sync rename event', { oldPath, newPath, error });
				hasError = true;
			}
		}

		for (const [path, pending] of fileActions) {
			try {
				if (pending.action === 'delete') {
					await this.syncEngine.deleteNote(path);
					continue;
				}

				const file = pending.file;
				if (!file) {
					const vaultFile = this.app.vault.getAbstractFileByPath(path);
					if (!(vaultFile instanceof TFile)) {
						continue;
					}
					pending.file = vaultFile;
				}

				const activeFile = pending.file;
				if (!activeFile) {
					continue;
				}

				const content = await this.app.vault.cachedRead(activeFile);
				const mtime = activeFile.stat.mtime;

				if (pending.action === 'create') {
					await this.syncEngine.createNote(path, content, mtime);
					continue;
				}

				await this.syncEngine.updateNote(path, content, mtime);
			} catch (error) {
				console.error('[Turso Sync] Failed to sync file event', {
					path,
					action: pending.action,
					error,
				});
				hasError = true;
			}
		}

		this.setSyncStatus(hasError ? 'error' : 'idle');
	}

	private async reconcileOnStartup(): Promise<void> {
		await this.manualSync();
	}

	async manualSync(): Promise<void> {
		if (!this.isOnline) {
			new Notice('Turso Sync: Cannot sync while offline');
			return;
		}

		this.setSyncStatus('syncing');

		const vaultNotes = this.app.vault.getMarkdownFiles().map((file) => ({
			file,
			path: file.path,
			mtime: file.stat.mtime,
		}));

		const snapshots = await Promise.all(
			vaultNotes.map(async (note) => ({
				path: note.path,
				content: await this.app.vault.cachedRead(note.file),
				mtime: note.mtime,
			})),
		);

		try {
			const result = await this.syncEngine.reconcile(snapshots);
			console.log('[Turso Sync] Manual sync completed', {
				uploadedMissingInDb: result.uploadedMissing.length,
				deletedMissingInVault: result.deletedOrphaned.length,
				divergedContent: result.diverged.length,
				uploadedPaths: result.uploadedMissing,
				deletedPaths: result.deletedOrphaned,
				divergedPaths: result.diverged,
			});

			if (result.diverged.length > 0) {
				console.warn('[Turso Sync] Content divergence detected during manual sync', {
					paths: result.diverged,
				});
			}

			this.setSyncStatus('idle');
			new Notice('Turso Sync: Manual sync completed');
		} catch (error) {
			console.error('[Turso Sync] Manual sync failed', { error });
			this.setSyncStatus('error');
			new Notice('Turso Sync: Manual sync failed. See console for details.');
			throw error;
		}
	}

	private onOnline = () => {
		this.isOnline = true;
		this.setSyncStatus('idle');
		void this.flushPendingChanges();
	};

	private onOffline = () => {
		this.isOnline = false;
		this.setSyncStatus('offline');
	};

	public setSyncStatus(status: SyncStatus) {
		if (!this.isOnline && status !== 'offline') {
			return;
		}
		this.syncStatus = status;
		this.updateStatusBar();
	}

	private updateStatusBar() {
		this.statusBarItemEl.removeClass(
			'turso-sync-idle',
			'turso-sync-syncing',
			'turso-sync-offline',
			'turso-sync-error',
		);

		switch (this.syncStatus) {
			case 'idle':
				this.statusBarItemEl.setText('Turso Sync: Idle');
				this.statusBarItemEl.addClass('turso-sync-idle');
				break;
			case 'syncing':
				this.statusBarItemEl.setText('Turso Sync: Syncing...');
				this.statusBarItemEl.addClass('turso-sync-syncing');
				break;
			case 'offline':
				this.statusBarItemEl.setText('Turso Sync: Offline');
				this.statusBarItemEl.addClass('turso-sync-offline');
				break;
			case 'error':
				this.statusBarItemEl.setText('Turso Sync: Error');
				this.statusBarItemEl.addClass('turso-sync-error');
				break;
		}
	}
}
