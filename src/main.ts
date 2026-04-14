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
type SyncSessionState = 'inactive' | 'initial-sync' | 'active';

export default class TursoSyncPlugin extends Plugin {
	statusBarItemEl!: HTMLElement;
	settings!: ObsidianSyncTursoSettings;
	tursoClient!: TursoClient;
	private isOnline = navigator.onLine;
	private syncStatus: SyncStatus = navigator.onLine ? 'idle' : 'offline';
	private syncEngine: SyncEngine | null = null;
	private attachmentSync: AttachmentSync | null = null;
	private readonly pendingFileActions = new Map<string, PendingFileAction>();
	private readonly pendingRenames = new Map<string, string>();
	private readonly syncStateListeners = new Set<() => void>();
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly debounceMs = 300;
	private _syncController: AbortController | null = null;
	private syncEnabled = false;
	private syncSessionState: SyncSessionState = 'inactive';

	get lastSyncCount(): number {
		return this.settings.lastSyncCount;
	}

	get lastSyncedAt(): number | null {
		return this.settings.lastSyncedAt;
	}

	get isSyncing(): boolean {
		return this._syncController !== null;
	}

	get hasStartedSync(): boolean {
		return this.syncEnabled;
	}

	get isInitialSyncing(): boolean {
		return this.syncSessionState === 'initial-sync';
	}

	get isSyncActive(): boolean {
		return this.syncSessionState === 'active';
	}

	onSyncStateChange(listener: () => void): () => void {
		this.syncStateListeners.add(listener);
		return () => {
			this.syncStateListeners.delete(listener);
		};
	}

	private notifySyncStateChange(): void {
		for (const listener of this.syncStateListeners) {
			listener();
		}
	}

	stopSync(): void {
		this.syncEnabled = false;
		this.syncSessionState = 'inactive';
		this.clearFlushTimer();
		this.pendingFileActions.clear();
		this.pendingRenames.clear();
		if (this._syncController) {
			this._syncController.abort();
			this._syncController = null;
		}
		this.tursoClient.close();
		this.syncEngine = null;
		this.setSyncStatus('idle');
		this.notifySyncStateChange();
		new Notice('Turso Sync: Sync stopped');
	}

	private resetSyncSession(): void {
		this.syncEnabled = false;
		this.syncSessionState = 'inactive';
		this.clearFlushTimer();
		this.pendingFileActions.clear();
		this.pendingRenames.clear();
		this.tursoClient.close();
		this.syncEngine = null;
	}

	async onload() {
		console.log('Loading Turso Sync plugin');

		this.tursoClient = new TursoClient();

		this.settings = await loadSettings(this);

		this.statusBarItemEl = this.addStatusBarItem();
		this.statusBarItemEl.addClass('turso-sync-status-bar');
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

	private isExcludedPath(path: string): boolean {
		return path === '.obsidian' || path.startsWith('.obsidian/');
	}

	private isNoteFile(file: TFile): boolean {
		return file.extension.toLowerCase() === 'md' && !this.isExcludedPath(file.path);
	}

	private isNotePath(path: string): boolean {
		return path.toLowerCase().endsWith('.md') && !this.isExcludedPath(path);
	}

	private recordRename(oldPath: string, newPath: string): void {
		if (!this.syncEnabled) {
			return;
		}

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
		if (!this.syncEnabled) {
			return;
		}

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
		if (!this.syncEnabled) {
			return;
		}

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
		if (!this.syncEnabled || !this.syncEngine || this._syncController) {
			return;
		}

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

	async startSync(): Promise<void> {
		let startupFailed = false;

		if (!this.settings.databaseUrl || !this.settings.apiToken) {
			new Notice('Turso Sync: Please configure database URL and API token');
			return;
		}

		if (this.isSyncing) {
			new Notice('Turso Sync: Already syncing');
			return;
		}

		this.syncEnabled = true;
		this.syncSessionState = 'initial-sync';
		this.pendingFileActions.clear();
		this.pendingRenames.clear();
		this.notifySyncStateChange();

		try {
			await this.saveSettings();
		} catch (error) {
			this.resetSyncSession();
			this.setSyncStatus(this.isOnline ? 'error' : 'offline');
			this.notifySyncStateChange();
			new Notice('Turso Sync: Failed to save settings before starting sync');
			throw error;
		}

		const syncController = new AbortController();
		this._syncController = syncController;
		this.setSyncStatus('syncing');

		try {
			this.tursoClient.connect({
				url: this.settings.databaseUrl,
				authToken: this.settings.apiToken,
			});
			this.syncEngine = new SyncEngine(this.tursoClient);

			if (!this.attachmentSync) {
				this.attachmentSync = new AttachmentSync(this.tursoClient);
				this.attachmentSync.registerVaultAttachmentWatchers(this);
			}

			const initialSyncCompleted = await this.runFullSync(syncController);
			if (
				initialSyncCompleted &&
				this._syncController === syncController &&
				!syncController.signal.aborted
			) {
				this.syncSessionState = 'active';
			} else if (this._syncController === syncController && !syncController.signal.aborted) {
				this.resetSyncSession();
			}
		} catch (error) {
			if (this._syncController === syncController && !syncController.signal.aborted) {
				startupFailed = true;
				this.resetSyncSession();
				this.setSyncStatus(this.isOnline ? 'error' : 'offline');
			}
			throw error;
		} finally {
			if (this._syncController === syncController) {
				this._syncController = null;
				if (this.syncEnabled && this.attachmentSync) {
					await this.attachmentSync.flushPendingAttachmentActions(this);
				}
				if (!startupFailed) {
					this.setSyncStatus(this.isOnline ? 'idle' : 'offline');
				}
			}
			this.notifySyncStateChange();
		}
	}

	async manualSync(): Promise<void> {
		if (!this.isOnline) {
			new Notice('Turso Sync: Cannot sync while offline');
			return;
		}

		if (!this.syncEnabled || !this.syncEngine) {
			new Notice('Turso Sync: Click Start Sync first');
			return;
		}

		if (this._syncController) {
			new Notice('Turso Sync: Already syncing');
			return;
		}

		const syncController = new AbortController();
		this._syncController = syncController;
		this.setSyncStatus('syncing');
		try {
			await this.runFullSync(syncController);
		} finally {
			if (this._syncController === syncController) {
				this._syncController = null;
				if (this.syncEnabled && this.attachmentSync) {
					await this.attachmentSync.flushPendingAttachmentActions(this);
				}
				this.setSyncStatus(this.isOnline ? 'idle' : 'offline');
			}
			this.notifySyncStateChange();
		}
	}

	private async runFullSync(syncController: AbortController): Promise<boolean> {
		if (!this.isOnline) {
			new Notice('Turso Sync: Cannot sync while offline');
			return false;
		}
		if (!this.syncEngine) {
			new Notice('Turso Sync: Click Start Sync first');
			return false;
		}

		const vaultNotes = this.app.vault
			.getMarkdownFiles()
			.filter((file) => !this.isExcludedPath(file.path))
			.map((file) => ({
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
			const noteResult = await this.syncEngine.reconcile(snapshots);

			if (syncController.signal.aborted) {
				return false;
			}

			if (!this.attachmentSync) {
				throw new Error('Attachment sync is not initialized');
			}

			const attachmentResult = await this.attachmentSync.reconcileVaultAttachments(
				this,
				syncController.signal,
			);

			if (syncController.signal.aborted) {
				return false;
			}

			const noteChangeCount = noteResult.uploadedMissing.length + noteResult.deletedOrphaned.length;
			const attachmentChangeCount =
				attachmentResult.uploadedMissing.length +
				attachmentResult.updatedExisting.length +
				attachmentResult.deletedOrphaned.length;
			const divergenceCount = noteResult.diverged.length;

			console.log('[Turso Sync] Manual sync completed', {
				uploadedMissingInDb: noteResult.uploadedMissing.length,
				deletedMissingInVault: noteResult.deletedOrphaned.length,
				divergedContent: noteResult.diverged.length,
				uploadedPaths: noteResult.uploadedMissing,
				deletedPaths: noteResult.deletedOrphaned,
				divergedPaths: noteResult.diverged,
				attachmentUploadedMissing: attachmentResult.uploadedMissing.length,
				attachmentUpdatedExisting: attachmentResult.updatedExisting.length,
				attachmentDeletedMissingInVault: attachmentResult.deletedOrphaned.length,
				attachmentUploadedPaths: attachmentResult.uploadedMissing,
				attachmentUpdatedPaths: attachmentResult.updatedExisting,
				attachmentDeletedPaths: attachmentResult.deletedOrphaned,
			});

			if (noteResult.diverged.length > 0) {
				console.warn('[Turso Sync] Content divergence detected during manual sync', {
					paths: noteResult.diverged,
				});
			}

			this.settings.lastSyncCount = noteChangeCount + attachmentChangeCount;
			this.settings.lastSyncedAt = Date.now();
			await this.saveSettings();
			this.notifySyncStateChange();
			new Notice(
				`Turso Sync: Synced ${this.settings.lastSyncCount} items (${noteChangeCount} notes, ${attachmentChangeCount} attachments)${
					divergenceCount > 0 ? `, ${divergenceCount} note conflicts detected` : ''
				}`,
			);
			return true;
		} catch (error) {
			if (syncController.signal.aborted) {
				return false;
			}
			console.error('[Turso Sync] Manual sync failed', { error });
			this.setSyncStatus('error');
			new Notice('Turso Sync: Sync failed. See console for details.');
			throw error;
		}
	}

	private onOnline = () => {
		this.isOnline = true;
		this.setSyncStatus(this._syncController ? 'syncing' : 'idle');
		if (this.syncEnabled) {
			void this.flushPendingChanges();
		}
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
		this.notifySyncStateChange();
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
