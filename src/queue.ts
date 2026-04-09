export interface QueueItem {
	id: string;
	operation: string;
	payload: Record<string, unknown>;
	createdAt: number;
	attempts: number;
	nextRetryAt: number;
	lastError?: string;
}

export type QueueStatus = 'idle' | 'draining' | 'offline';

export interface OfflineQueueOptions {
	storageKey?: string;
	maxRetries?: number;
	baseRetryDelayMs?: number;
	maxRetryDelayMs?: number;
	isOnline?: () => boolean;
}

export interface QueueStats {
	size: number;
	status: QueueStatus;
	isDraining: boolean;
}

type QueueProcessor = (item: QueueItem) => Promise<void>;
type EnqueueInput = Pick<QueueItem, 'operation' | 'payload'>;

export class OfflineQueue {
	private readonly storageKey: string;
	private readonly maxRetries: number;
	private readonly baseRetryDelayMs: number;
	private readonly maxRetryDelayMs: number;
	private readonly isOnline: () => boolean;

	private queue: QueueItem[] = [];
	private status: QueueStatus = 'idle';
	private isDraining = false;
	private activeProcessor: QueueProcessor | null = null;
	private onlineHandler: (() => void) | null = null;

	constructor(options: OfflineQueueOptions = {}) {
		this.storageKey = options.storageKey ?? 'obsidian-sync-turso-offline-queue';
		this.maxRetries = options.maxRetries ?? 3;
		this.baseRetryDelayMs = options.baseRetryDelayMs ?? 500;
		this.maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;
		this.isOnline =
			options.isOnline ??
			(() => {
				if (typeof navigator === 'undefined') {
					return true;
				}

				return navigator.onLine;
			});

		this.queue = this.loadQueue();
	}

	enqueue(input: EnqueueInput): QueueItem {
		const item: QueueItem = {
			id: this.createId(),
			operation: input.operation,
			payload: input.payload,
			createdAt: Date.now(),
			attempts: 0,
			nextRetryAt: Date.now(),
		};

		this.queue.push(item);
		this.persist();

		if (!this.isOnline()) {
			this.status = 'offline';
		}

		return item;
	}

	async drain(processor: QueueProcessor): Promise<void> {
		this.activeProcessor = processor;

		if (this.isDraining) {
			return;
		}

		if (!this.isOnline()) {
			this.status = 'offline';
			return;
		}

		this.isDraining = true;
		this.status = 'draining';

		try {
			let index = 0;
			while (index < this.queue.length) {
				if (!this.isOnline()) {
					this.status = 'offline';
					break;
				}

				const item = this.queue[index];
				const now = Date.now();
				if (item.nextRetryAt > now) {
					index += 1;
					continue;
				}

				try {
					await processor(item);
					this.queue.splice(index, 1);
					this.persist();
				} catch (error) {
					item.attempts += 1;
					item.lastError = error instanceof Error ? error.message : String(error);

					if (item.attempts > this.maxRetries) {
						this.queue.splice(index, 1);
					} else {
						item.nextRetryAt = Date.now() + this.getBackoffDelay(item.attempts);
						index += 1;
					}

					this.persist();
				}
			}
		} finally {
			this.isDraining = false;
			this.status = this.isOnline() ? 'idle' : 'offline';
		}
	}

	clear(): void {
		this.queue = [];
		this.persist();
		this.status = this.isOnline() ? 'idle' : 'offline';
	}

	startAutoDrain(processor: QueueProcessor): void {
		this.activeProcessor = processor;

		if (typeof window === 'undefined') {
			return;
		}

		if (this.onlineHandler) {
			window.removeEventListener('online', this.onlineHandler);
		}

		this.onlineHandler = () => {
			if (this.activeProcessor) {
				void this.drain(this.activeProcessor);
			}
		};

		window.addEventListener('online', this.onlineHandler);
	}

	stopAutoDrain(): void {
		if (typeof window === 'undefined' || !this.onlineHandler) {
			return;
		}

		window.removeEventListener('online', this.onlineHandler);
		this.onlineHandler = null;
	}

	getSize(): number {
		return this.queue.length;
	}

	getStatus(): QueueStatus {
		return this.status;
	}

	getStats(): QueueStats {
		return {
			size: this.queue.length,
			status: this.status,
			isDraining: this.isDraining,
		};
	}

	getItems(): QueueItem[] {
		return this.queue.map((item) => ({ ...item }));
	}

	private getBackoffDelay(attempt: number): number {
		const delay = this.baseRetryDelayMs * 2 ** Math.max(0, attempt - 1);
		return Math.min(this.maxRetryDelayMs, delay);
	}

	private loadQueue(): QueueItem[] {
		if (typeof localStorage === 'undefined') {
			return [];
		}

		try {
			const raw = localStorage.getItem(this.storageKey);
			if (!raw) {
				return [];
			}

			const parsed = JSON.parse(raw) as QueueItem[];
			if (!Array.isArray(parsed)) {
				return [];
			}

			return parsed.filter(
				(entry) => typeof entry?.id === 'string' && typeof entry?.operation === 'string',
			);
		} catch {
			return [];
		}
	}

	private persist(): void {
		if (typeof localStorage === 'undefined') {
			return;
		}

		try {
			localStorage.setItem(this.storageKey, JSON.stringify(this.queue));
		} catch {
			// Ignore localStorage errors (quota exceeded, private browsing, etc.)
		}
	}

	private createId(): string {
		if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
			return crypto.randomUUID();
		}

		return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
	}
}
