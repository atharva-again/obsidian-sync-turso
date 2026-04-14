import { type Plugin, type TAbstractFile, TFile } from 'obsidian';
import type TursoSyncPlugin from './main';
import type { TursoClient } from './turso-client';

export interface AttachmentSyncResult {
	action: 'create' | 'update' | 'delete';
	status: 'applied' | 'skipped';
	id: string;
	rowsAffected: number;
	reason?: string;
}

export interface AttachmentRecordInput {
	id: string;
	notePath: string;
	filename: string;
	data: Uint8Array;
	mimeType: string;
	size: number;
}

export interface AttachmentReconciliationResult {
	uploadedMissing: string[];
	updatedExisting: string[];
	deletedOrphaned: string[];
}

type AttachmentRow = {
	id: string;
	notePath: string;
	filename: string;
	size: number;
	data: Uint8Array | ArrayBuffer | number[] | null;
};

type PendingAttachmentAction = 'upsert' | 'delete';

export class AttachmentSync {
	private readonly initialization: Promise<void>;
	private readonly pendingAttachmentActions = new Map<string, PendingAttachmentAction>();

	constructor(private readonly tursoClient: TursoClient) {
		this.initialization = this.ensureAttachmentsTable();
	}

	async createAttachment(input: AttachmentRecordInput): Promise<AttachmentSyncResult> {
		await this.initialization;

		const result = await this.tursoClient.execute(
			`INSERT INTO attachments (id, notePath, filename, data, mimeType, size)
			 VALUES (:id, :notePath, :filename, :data, :mimeType, :size)
			 ON CONFLICT(id) DO UPDATE SET
			   notePath = excluded.notePath,
			   filename = excluded.filename,
			   data = excluded.data,
			   mimeType = excluded.mimeType,
			   size = excluded.size`,
			{
				id: input.id,
				notePath: input.notePath,
				filename: input.filename,
				data: input.data,
				mimeType: input.mimeType,
				size: input.size,
			},
		);

		const rowsAffected = result.rowsAffected ?? 0;
		return {
			action: 'create',
			status: rowsAffected > 0 ? 'applied' : 'skipped',
			id: input.id,
			rowsAffected,
			reason: rowsAffected > 0 ? undefined : 'Skipped by LWW: existing row is newer',
		};
	}

	async updateAttachment(input: AttachmentRecordInput): Promise<AttachmentSyncResult> {
		await this.initialization;

		const result = await this.tursoClient.execute(
			`UPDATE attachments
			 SET
			   notePath = :notePath,
			   filename = :filename,
			   data = :data,
			   mimeType = :mimeType,
			   size = :size
			 WHERE id = :id`,
			{
				id: input.id,
				notePath: input.notePath,
				filename: input.filename,
				data: input.data,
				mimeType: input.mimeType,
				size: input.size,
			},
		);

		if ((result.rowsAffected ?? 0) === 0) {
			return this.createAttachment(input);
		}

		return {
			action: 'update',
			status: 'applied',
			id: input.id,
			rowsAffected: result.rowsAffected ?? 0,
		};
	}

	async deleteAttachment(id: string): Promise<AttachmentSyncResult> {
		await this.initialization;

		const result = await this.tursoClient.execute(`DELETE FROM attachments WHERE id = :id`, { id });
		const rowsAffected = result.rowsAffected ?? 0;

		return {
			action: 'delete',
			status: rowsAffected > 0 ? 'applied' : 'skipped',
			id,
			rowsAffected,
			reason: rowsAffected > 0 ? undefined : 'Attachment not found',
		};
	}

	async reconcileVaultAttachments(
		plugin: Plugin,
		signal?: AbortSignal,
	): Promise<AttachmentReconciliationResult> {
		await this.initialization;

		const attachmentFiles = plugin.app.vault
			.getFiles()
			.filter((file) => this.isAttachmentFile(file));

		const snapshots = await Promise.all(
			attachmentFiles.map(async (file) => ({
				input: this.toAttachmentInput(file, await plugin.app.vault.readBinary(file)),
			})),
		);

		if (signal?.aborted) {
			return {
				uploadedMissing: [],
				updatedExisting: [],
				deletedOrphaned: [],
			};
		}

		const rows = await this.tursoClient.execute(
			`SELECT id, notePath, filename, size, data FROM attachments`,
		);
		const dbRows = rows.rows as unknown as AttachmentRow[];
		const dbById = new Map(dbRows.map((row) => [row.id, row]));
		const vaultById = new Map(snapshots.map(({ input }) => [input.id, input]));

		const uploadedMissing: string[] = [];
		const updatedExisting: string[] = [];
		const deletedOrphaned: string[] = [];

		for (const { input } of snapshots) {
			if (signal?.aborted) {
				return {
					uploadedMissing,
					updatedExisting,
					deletedOrphaned,
				};
			}

			const dbRow = dbById.get(input.id);
			if (!dbRow) {
				const result = await this.createAttachment(input);
				if (result.status === 'applied') {
					uploadedMissing.push(input.id);
				}
				continue;
			}

			if (
				dbRow.notePath !== input.notePath ||
				dbRow.filename !== input.filename ||
				dbRow.size !== input.size ||
				!this.areBinaryValuesEqual(dbRow.data, input.data)
			) {
				const result = await this.updateAttachment(input);
				if (result.status === 'applied') {
					updatedExisting.push(input.id);
				}
			}
		}

		for (const row of dbRows) {
			if (signal?.aborted) {
				return {
					uploadedMissing,
					updatedExisting,
					deletedOrphaned,
				};
			}

			if (vaultById.has(row.id)) {
				continue;
			}

			const result = await this.deleteAttachment(row.id);
			if (result.status === 'applied') {
				deletedOrphaned.push(row.id);
			}
		}

		return {
			uploadedMissing,
			updatedExisting,
			deletedOrphaned,
		};
	}

	async flushPendingAttachmentActions(plugin: Plugin): Promise<void> {
		if (this.pendingAttachmentActions.size === 0) {
			return;
		}

		const pending = [...this.pendingAttachmentActions.entries()];
		this.pendingAttachmentActions.clear();

		for (const [path, action] of pending) {
			if (action === 'delete') {
				await this.deleteAttachment(path);
				continue;
			}

			const abstractFile = plugin.app.vault.getAbstractFileByPath(path);
			if (!(abstractFile instanceof TFile) || !this.isAttachmentFile(abstractFile)) {
				continue;
			}

			const binary = await plugin.app.vault.readBinary(abstractFile);
			await this.updateAttachment(this.toAttachmentInput(abstractFile, binary));
		}
	}

	registerVaultAttachmentWatchers(plugin: Plugin): void {
		const syncPlugin = plugin as TursoSyncPlugin;

		const handleUpsert = async (file: TFile, action: 'create' | 'update'): Promise<void> => {
			if (!syncPlugin.hasStartedSync) {
				return;
			}

			if (!this.isAttachmentFile(file)) {
				return;
			}

			if (syncPlugin.isSyncing) {
				this.queueAttachmentAction(file.path, 'upsert');
				return;
			}

			const binary = await plugin.app.vault.readBinary(file);
			const input = this.toAttachmentInput(file, binary);

			if (action === 'create') {
				await this.createAttachment(input);
				return;
			}

			await this.updateAttachment(input);
		};

		plugin.registerEvent(
			plugin.app.vault.on('create', (file) => {
				if (file instanceof TFile) {
					void handleUpsert(file, 'create');
				}
			}),
		);

		plugin.registerEvent(
			plugin.app.vault.on('modify', (file) => {
				if (file instanceof TFile) {
					void handleUpsert(file, 'update');
				}
			}),
		);

		plugin.registerEvent(
			plugin.app.vault.on('delete', (file) => {
				if (!syncPlugin.hasStartedSync) {
					return;
				}

				if (this.isAttachmentFile(file)) {
					if (syncPlugin.isSyncing) {
						this.queueAttachmentAction(file.path, 'delete');
						return;
					}

					void this.deleteAttachment(file.path);
				}
			}),
		);

		plugin.registerEvent(
			plugin.app.vault.on('rename', (file, oldPath) => {
				if (!syncPlugin.hasStartedSync) {
					return;
				}

				if (!(file instanceof TFile) || !this.isAttachmentFile(file)) {
					return;
				}

				if (syncPlugin.isSyncing) {
					this.queueAttachmentAction(oldPath, 'delete');
					this.queueAttachmentAction(file.path, 'upsert');
					return;
				}

				void (async () => {
					await this.deleteAttachment(oldPath);
					const binary = await plugin.app.vault.readBinary(file);
					await this.createAttachment(this.toAttachmentInput(file, binary));
				})();
			}),
		);
	}

	private async ensureAttachmentsTable(): Promise<void> {
		await this.tursoClient.execute(
			`CREATE TABLE IF NOT EXISTS attachments (
				id TEXT PRIMARY KEY,
				notePath TEXT NOT NULL,
				filename TEXT NOT NULL,
				data BLOB NOT NULL,
				mimeType TEXT NOT NULL,
				size INTEGER NOT NULL
			)`,
		);

		await this.tursoClient.execute(
			`CREATE INDEX IF NOT EXISTS idx_attachments_notePath ON attachments (notePath)`,
		);
	}

	private isAttachmentFile(file: TAbstractFile): file is TFile {
		return (
			file instanceof TFile &&
			file.extension.toLowerCase() !== 'md' &&
			file.path !== '.obsidian' &&
			!file.path.startsWith('.obsidian/')
		);
	}

	private queueAttachmentAction(path: string, action: PendingAttachmentAction): void {
		const existing = this.pendingAttachmentActions.get(path);
		if (!existing) {
			this.pendingAttachmentActions.set(path, action);
			return;
		}

		if (existing === 'upsert' && action === 'delete') {
			this.pendingAttachmentActions.set(path, 'delete');
			return;
		}

		if (existing === 'delete' && action === 'upsert') {
			this.pendingAttachmentActions.set(path, 'upsert');
		}
	}

	private areBinaryValuesEqual(stored: AttachmentRow['data'], candidate: Uint8Array): boolean {
		const storedBytes = this.toUint8Array(stored);
		if (!storedBytes) {
			return false;
		}

		if (storedBytes.byteLength !== candidate.byteLength) {
			return false;
		}

		for (let index = 0; index < storedBytes.byteLength; index += 1) {
			if (storedBytes[index] !== candidate[index]) {
				return false;
			}
		}

		return true;
	}

	private toUint8Array(value: AttachmentRow['data']): Uint8Array | null {
		if (value instanceof Uint8Array) {
			return value;
		}

		if (value instanceof ArrayBuffer) {
			return new Uint8Array(value);
		}

		if (Array.isArray(value)) {
			return new Uint8Array(value);
		}

		return null;
	}

	private toAttachmentInput(file: TFile, binary: ArrayBuffer): AttachmentRecordInput {
		const data = new Uint8Array(binary);
		return {
			id: file.path,
			notePath: file.parent?.path ?? '',
			filename: file.name,
			data,
			mimeType: this.detectMimeType(file.name),
			size: data.byteLength,
		};
	}

	private detectMimeType(filename: string): string {
		const extension = filename.split('.').pop()?.toLowerCase();

		switch (extension) {
			case 'png':
				return 'image/png';
			case 'jpg':
			case 'jpeg':
				return 'image/jpeg';
			case 'gif':
				return 'image/gif';
			case 'webp':
				return 'image/webp';
			case 'svg':
				return 'image/svg+xml';
			case 'pdf':
				return 'application/pdf';
			case 'mp3':
				return 'audio/mpeg';
			case 'wav':
				return 'audio/wav';
			case 'mp4':
				return 'video/mp4';
			case 'mov':
				return 'video/quicktime';
			case 'json':
				return 'application/json';
			case 'csv':
				return 'text/csv';
			default:
				return 'application/octet-stream';
		}
	}
}
