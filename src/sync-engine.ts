import type { TursoClient } from './turso-client';

export interface SyncOperationResult {
	action: 'create' | 'update' | 'delete' | 'rename';
	status: 'applied' | 'skipped';
	path: string;
	rowsAffected: number;
	reason?: string;
}

type NoteRow = {
	path: string;
	content: string;
	frontmatter: string | null;
	created_at: number;
	updated_at: number;
	deleted_at: number | null;
};

export interface VaultNoteSnapshot {
	path: string;
	content: string;
	mtime: number;
}

export interface ReconciliationResult {
	uploadedMissing: string[];
	deletedOrphaned: string[];
	diverged: string[];
}

export class SyncEngine {
	private readonly initialization: Promise<void>;

	constructor(private readonly tursoClient: TursoClient) {
		this.initialization = this.ensureNotesTable();
	}

	async createNote(path: string, content: string, mtime: number): Promise<SyncOperationResult> {
		return this.upsertNote(path, content, mtime, 'create');
	}

	async updateNote(path: string, content: string, mtime: number): Promise<SyncOperationResult> {
		return this.upsertNote(path, content, mtime, 'update');
	}

	async deleteNote(path: string): Promise<SyncOperationResult> {
		await this.initialization;

		const deletedAt = Date.now();
		const result = await this.tursoClient.execute(
			`INSERT INTO notes (path, content, frontmatter, created_at, updated_at, deleted_at)
			 VALUES (:path, '', NULL, :deletedAt, :deletedAt, :deletedAt)
			 ON CONFLICT(path) DO UPDATE SET
			   content = '',
			   frontmatter = NULL,
			   updated_at = excluded.updated_at,
			   deleted_at = excluded.deleted_at
			 WHERE excluded.updated_at > notes.updated_at`,
			{ path, deletedAt },
		);

		const rowsAffected = result.rowsAffected ?? 0;
		return {
			action: 'delete',
			status: rowsAffected > 0 ? 'applied' : 'skipped',
			path,
			rowsAffected,
			reason: rowsAffected > 0 ? undefined : 'Skipped by LWW: existing row is newer',
		};
	}

	async renameNote(oldPath: string, newPath: string): Promise<SyncOperationResult> {
		await this.initialization;

		const sourceRows = await this.tursoClient.execute(
			`SELECT content, frontmatter, created_at, updated_at, deleted_at
			 FROM notes
			 WHERE path = :oldPath`,
			{ oldPath },
		);

		if (sourceRows.rows.length === 0) {
			return {
				action: 'rename',
				status: 'skipped',
				path: newPath,
				rowsAffected: 0,
				reason: `Source path not found: ${oldPath}`,
			};
		}

		const source = sourceRows.rows[0] as unknown as NoteRow;
		const renamedAt = Date.now();

		const upsertResult = await this.tursoClient.execute(
			`INSERT INTO notes (path, content, frontmatter, created_at, updated_at, deleted_at)
			 VALUES (:newPath, :content, :frontmatter, :createdAt, :renamedAt, :deletedAt)
			 ON CONFLICT(path) DO UPDATE SET
			   content = excluded.content,
			   frontmatter = excluded.frontmatter,
			   updated_at = excluded.updated_at,
			   deleted_at = excluded.deleted_at
			 WHERE excluded.updated_at > notes.updated_at`,
			{
				newPath,
				content: source.content,
				frontmatter: source.frontmatter,
				createdAt: source.created_at,
				renamedAt,
				deletedAt: source.deleted_at,
			},
		);

		const rowsAffected = upsertResult.rowsAffected ?? 0;
		if (rowsAffected === 0) {
			return {
				action: 'rename',
				status: 'skipped',
				path: newPath,
				rowsAffected: 0,
				reason: 'Skipped by LWW: destination row is newer',
			};
		}

		await this.tursoClient.execute(`DELETE FROM notes WHERE path = :oldPath`, { oldPath });

		return {
			action: 'rename',
			status: 'applied',
			path: newPath,
			rowsAffected,
		};
	}

	async reconcile(vaultNotes: VaultNoteSnapshot[]): Promise<ReconciliationResult> {
		await this.initialization;

		const dbRowsResult = await this.tursoClient.execute(
			`SELECT path, content, frontmatter, created_at, updated_at, deleted_at FROM notes`,
		);

		const dbRows = dbRowsResult.rows as unknown as NoteRow[];
		const activeDbRows = dbRows.filter((row) => row.deleted_at === null);

		const vaultByPath = new Map(vaultNotes.map((note) => [note.path, note]));
		const dbByPath = new Map(activeDbRows.map((row) => [row.path, row]));

		const uploadedMissing: string[] = [];
		const deletedOrphaned: string[] = [];
		const diverged: string[] = [];

		for (const [path, vaultNote] of vaultByPath.entries()) {
			const dbNote = dbByPath.get(path);
			if (!dbNote) {
				const result = await this.createNote(path, vaultNote.content, vaultNote.mtime);
				if (result.status === 'applied') {
					uploadedMissing.push(path);
				}
				continue;
			}

			if (dbNote.content !== vaultNote.content) {
				diverged.push(path);
			}
		}

		for (const dbNote of activeDbRows) {
			if (vaultByPath.has(dbNote.path)) {
				continue;
			}

			const result = await this.deleteNote(dbNote.path);
			if (result.status === 'applied') {
				deletedOrphaned.push(dbNote.path);
			}
		}

		return {
			uploadedMissing,
			deletedOrphaned,
			diverged,
		};
	}

	private async upsertNote(
		path: string,
		content: string,
		mtime: number,
		action: 'create' | 'update',
	): Promise<SyncOperationResult> {
		await this.initialization;

		const frontmatter = this.extractFrontmatter(content);
		const updatedAt = Number.isFinite(mtime) ? Math.floor(mtime) : Date.now();

		const result = await this.tursoClient.execute(
			`INSERT INTO notes (path, content, frontmatter, created_at, updated_at, deleted_at)
			 VALUES (:path, :content, :frontmatter, :updatedAt, :updatedAt, NULL)
			 ON CONFLICT(path) DO UPDATE SET
			   content = excluded.content,
			   frontmatter = excluded.frontmatter,
			   updated_at = excluded.updated_at,
			   deleted_at = NULL
			 WHERE excluded.updated_at > notes.updated_at`,
			{ path, content, frontmatter, updatedAt },
		);

		const rowsAffected = result.rowsAffected ?? 0;
		return {
			action,
			status: rowsAffected > 0 ? 'applied' : 'skipped',
			path,
			rowsAffected,
			reason: rowsAffected > 0 ? undefined : 'Skipped by LWW: existing row is newer',
		};
	}

	private async ensureNotesTable(): Promise<void> {
		await this.tursoClient.execute(
			`CREATE TABLE IF NOT EXISTS notes (
				path TEXT PRIMARY KEY,
				content TEXT NOT NULL,
				frontmatter TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				deleted_at INTEGER
			)`,
		);

		await this.tursoClient.execute(
			`CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes (updated_at)`,
		);
	}

	private extractFrontmatter(content: string): string | null {
		const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n?/);
		if (!frontmatterMatch) {
			return null;
		}

		return frontmatterMatch[1]?.trim() ?? null;
	}
}
