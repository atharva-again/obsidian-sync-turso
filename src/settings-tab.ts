import { type App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type TursoSyncPlugin from './main';

export class TursoSyncSettingTab extends PluginSettingTab {
	plugin: TursoSyncPlugin;

	constructor(app: App, plugin: TursoSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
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
			.setName('Sync Interval')
			.setDesc('How often to sync automatically (in minutes). Set to 0 to disable auto-sync.')
			.addText((text) => {
				text.inputEl.type = 'number';
				text
					.setPlaceholder('30')
					.setValue(this.plugin.settings.syncInterval.toString())
					.onChange(async (value) => {
						const interval = parseInt(value, 10);
						if (!Number.isNaN(interval)) {
							this.plugin.settings.syncInterval = interval;
							await this.plugin.saveSettings();
						}
					});
				return text;
			});

		new Setting(containerEl)
			.setName('Test Connection')
			.setDesc('Test the connection to your Turso database')
			.addButton((button) =>
				button.setButtonText('Test Connection').onClick(async () => {
					new Notice('Testing connection... (UI only)');
				}),
			);

		new Setting(containerEl)
			.setName('Sync Now')
			.setDesc('Manually trigger a sync with the Turso database')
			.addButton((button) =>
				button
					.setButtonText('Sync Now')
					.setCta()
					.onClick(async () => {
						await this.plugin.manualSync();
					}),
			);
	}
}
