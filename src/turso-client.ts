import { type Client, createClient, type InArgs, type ResultSet } from '@libsql/client/web';

export interface TursoClientConfig {
	url: string;
	authToken?: string;
}

export class TursoClient {
	private client: Client | null = null;
	private config: TursoClientConfig | null = null;

	get isConnected(): boolean {
		return this.client !== null && !this.client.closed;
	}

	connect(config: TursoClientConfig): void {
		if (this.client && !this.client.closed) {
			this.client.close();
		}

		this.config = config;
		this.client = createClient({
			url: config.url,
			authToken: config.authToken,
		});
	}

	async execute(sql: string, params?: InArgs): Promise<ResultSet> {
		if (!this.client || this.client.closed) {
			if (this.config) {
				this.connect(this.config);
			} else {
				throw new Error('Turso client is not connected. Call connect() first.');
			}
		}

		const client = this.client;
		if (!client || client.closed) {
			throw new Error('Turso client is not connected. Call connect() first.');
		}

		return client.execute({
			sql,
			args: params,
		});
	}

	close(): void {
		if (this.client && !this.client.closed) {
			this.client.close();
		}
	}

	async testConnection(config: TursoClientConfig): Promise<{ success: boolean; error?: string }> {
		try {
			const testClient = createClient({
				url: config.url,
				authToken: config.authToken,
			});

			const result = await testClient.execute({ sql: 'SELECT 1 as test', args: {} });
			testClient.close();

			if (result.rows && result.rows.length > 0) {
				return { success: true };
			}

			return { success: false, error: 'Unexpected response from server' };
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown error';
			console.error('[Turso Sync] Connection test failed:', message);
			return { success: false, error: message };
		}
	}
}
