import {
	type Client,
	createClient,
	type InArgs,
	type Replicated,
	type ResultSet,
} from '@libsql/client';

export interface TursoClientConfig {
	localDbPath: string;
	syncUrl: string;
	authToken?: string;
	syncIntervalSeconds?: number;
}

type QueuedOperation = {
	sql: string;
	params?: InArgs;
};

export class TursoClient {
	private client: Client | null = null;
	private config: TursoClientConfig | null = null;
	private offlineQueue: QueuedOperation[] = [];

	get isConnected(): boolean {
		return this.client !== null && !this.client.closed;
	}

	connect(config: TursoClientConfig): void {
		if (this.client && !this.client.closed) {
			this.client.close();
		}

		this.config = config;
		this.client = createClient({
			url: `file:${config.localDbPath}`,
			syncUrl: config.syncUrl,
			authToken: config.authToken,
			syncInterval: config.syncIntervalSeconds ?? 60,
			offline: true,
			readYourWrites: true,
		});

		void this.flushOfflineQueue();
	}

	async execute(sql: string, params?: InArgs): Promise<ResultSet> {
		if (!this.client || this.client.closed) {
			if (this.config) {
				this.connect(this.config);
			} else {
				this.offlineQueue.push({ sql, params });
				throw new Error('Turso client is not connected. Operation queued for later execution.');
			}
		}

		const client = this.client;
		if (!client || client.closed) {
			this.offlineQueue.push({ sql, params });
			throw new Error('Turso client is not connected. Operation queued for later execution.');
		}

		try {
			return await client.execute({
				sql,
				args: params,
			});
		} catch (error) {
			this.offlineQueue.push({ sql, params });
			throw error;
		}
	}

	async sync(): Promise<Replicated> {
		if (!this.client || this.client.closed) {
			throw new Error('Turso client is not connected. Call connect() first.');
		}

		await this.flushOfflineQueue();
		return this.client.sync();
	}

	close(): void {
		if (this.client && !this.client.closed) {
			this.client.close();
		}
	}

	private async flushOfflineQueue(): Promise<void> {
		if (!this.client || this.client.closed || this.offlineQueue.length === 0) {
			return;
		}

		const pending = [...this.offlineQueue];
		this.offlineQueue = [];

		for (const operation of pending) {
			try {
				await this.client.execute({
					sql: operation.sql,
					args: operation.params,
				});
			} catch {
				this.offlineQueue.push(operation);
			}
		}
	}
}
