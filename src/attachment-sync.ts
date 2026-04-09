import { type Plugin, type TAbstractFile, TFile } from 'obsidian';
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

export class AttachmentSync {
	private readonly initialization: Promise<void>;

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

	registerVaultAttachmentWatchers(plugin: Plugin): void {
		const handleUpsert = async (file: TFile, action: 'create' | 'update'): Promise<void> => {
			if (!this.isAttachmentFile(file)) {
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
				if (this.isAttachmentFile(file)) {
					void this.deleteAttachment(file.path);
				}
			}),
		);

		plugin.registerEvent(
			plugin.app.vault.on('rename', (file, oldPath) => {
				if (!(file instanceof TFile) || !this.isAttachmentFile(file)) {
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
		return file instanceof TFile && file.extension.toLowerCase() !== 'md';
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
