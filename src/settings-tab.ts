import { type App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type TursoSyncPlugin from './main';

export class TursoSyncSettingTab extends PluginSettingTab {
	plugin: TursoSyncPlugin;

	constructor(app: App, plugin: TursoSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
		const unregister = this.plugin.onSyncStateChange(() => this.display());
		this.plugin.register(unregister);
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		new Setting(containerEl)
			.setName('Turso Database URL')
			.setDesc(
				'The URL of your Turso database (e.g., libsql://your-db-name-your-username.turso.io)',
			)
			.addText((text) =>
				text
					.setPlaceholder('libsql://...')
					.setValue(this.plugin.settings.databaseUrl)
					.onChange(async (value) => {
						this.plugin.settings.databaseUrl = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('API Token')
			.setDesc('Your Turso database API token')
			.addText((text) => {
				text
					.setPlaceholder('Enter your API token')
					.setValue(this.plugin.settings.apiToken)
					.onChange(async (value) => {
						this.plugin.settings.apiToken = value;
						await this.plugin.saveSettings();
					});
				text.inputEl.type = 'password';
				return text;
			});

		new Setting(containerEl)
			.setName('Excluded Folders')
			.setDesc('Comma-separated list of folders to exclude from sync')
			.addText((text) =>
				text
					.setPlaceholder('e.g., .obsidian, templates')
					.setValue(this.plugin.settings.excludedFolders.join(', '))
					.onChange(async (value) => {
						this.plugin.settings.excludedFolders = value
							.split(',')
							.map((s) => s.trim())
							.filter((s) => s.length > 0);
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName('Test Connection')
			.setDesc('Test the remote connection to your Turso database')
			.addButton((button) =>
				button.setButtonText('Test Connection').onClick(async () => {
					if (!this.plugin.settings.databaseUrl || !this.plugin.settings.apiToken) {
						new Notice('Please enter database URL and API token first');
						return;
					}

					new Notice('Testing connection...');
					const result = await this.plugin.tursoClient.testConnection({
						url: this.plugin.settings.databaseUrl,
						authToken: this.plugin.settings.apiToken || undefined,
					});

					if (result.success) {
						new Notice('Connection successful!');
					} else {
						new Notice(`Connection failed: ${result.error}`);
					}
				}),
			);

		new Setting(containerEl)
			.setName('Syncing Status')
			.setDesc(this.createSyncStatusDesc())
			.addButton((button) => {
				if (this.plugin.isInitialSyncing) {
					button.setButtonText('Starting Sync…').setDisabled(true);
					button.buttonEl.addClass('turso-sync-button-loading');
					button.buttonEl.createSpan({ cls: 'turso-sync-spinner' });
					return button;
				}

				if (this.plugin.isSyncActive) {
					button.setButtonText('Sync Active').setDisabled(true);
					button.buttonEl.addClass('turso-sync-button-active');
					return button;
				}

				button
					.setButtonText('Start Sync')
					.setCta()
					.onClick(() => {
						void this.plugin.startSync().catch((error: unknown) => {
							console.error('[Turso Sync] Failed to start sync', { error });
							new Notice('Turso Sync: Failed to start sync. See console for details.');
						});
					});
				return button;
			})
			.addButton((button) => {
				if (!this.plugin.hasStartedSync) {
					button.setButtonText('Stop Sync').setDisabled(true);
					return button;
				}

				button.setButtonText('Stop Sync').onClick(() => {
					this.plugin.stopSync();
				});
				return button;
			});
	}

	private getSyncStatusDesc(): string {
		if (navigator.onLine === false && this.plugin.hasStartedSync) {
			return this.plugin.isInitialSyncing
				? 'Initial sync paused while offline. Reconnect to continue or stop sync.'
				: 'Sync active but currently offline. Live changes will resume syncing when you reconnect.';
		}
		if (this.plugin.isInitialSyncing) {
			return 'Initial sync in progress. Your notes are being reconciled before live sync becomes active.';
		}
		if (this.plugin.isSyncActive && this.plugin.isSyncing) {
			return 'Sync active. Checking for new note changes right now.';
		}
		if (this.plugin.isSyncActive) {
			const lastCount = this.plugin.lastSyncCount;
			const lastAt = this.plugin.lastSyncedAt;
			if (lastAt !== null) {
				const time = new Date(lastAt).toLocaleTimeString();
				return `Sync active. Initial sync completed with ${lastCount} note changes at ${time}.`;
			}
			return 'Sync active. Live note changes will continue syncing automatically.';
		}
		if (this.plugin.isSyncing) {
			return 'Syncing in progress...';
		}
		if (!this.plugin.hasStartedSync) {
			const lastCount = this.plugin.lastSyncCount;
			const lastAt = this.plugin.lastSyncedAt;
			if (lastAt !== null) {
				const time = new Date(lastAt).toLocaleTimeString();
				return `Stopped. Last sync: ${lastCount} notes at ${time}`;
			}
			return 'Click Start Sync to begin syncing';
		}

		const lastCount = this.plugin.lastSyncCount;
		const lastAt = this.plugin.lastSyncedAt;
		if (lastAt !== null) {
			const date = new Date(lastAt);
			const time = date.toLocaleTimeString();
			return `Sync ready. Last sync: ${lastCount} notes at ${time}`;
		}
		return 'Sync ready. Click Start Sync to run the first sync';
	}

	private createSyncStatusDesc(): DocumentFragment | string {
		const description = this.getSyncStatusDesc();
		if (!this.plugin.isInitialSyncing) {
			return description;
		}

		const fragment = document.createDocumentFragment();
		const spinner = document.createElement('span');
		spinner.className = 'turso-sync-spinner';
		spinner.setAttribute('aria-hidden', 'true');
		fragment.append(spinner, description);
		return fragment;
	}
}
