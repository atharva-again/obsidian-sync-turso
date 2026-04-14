import type { Plugin } from 'obsidian';

export interface ObsidianSyncTursoSettings {
	apiToken: string;
	databaseUrl: string;
	excludedFolders: string[];
	lastSyncCount: number;
	lastSyncedAt: number | null;
}

export const DEFAULT_SETTINGS: ObsidianSyncTursoSettings = {
	apiToken: '',
	databaseUrl: '',
	excludedFolders: [],
	lastSyncCount: 0,
	lastSyncedAt: null,
};

export async function loadSettings(plugin: Plugin): Promise<ObsidianSyncTursoSettings> {
	return Object.assign({}, DEFAULT_SETTINGS, await plugin.loadData());
}

export async function saveSettings(
	plugin: Plugin,
	settings: ObsidianSyncTursoSettings,
): Promise<void> {
	await plugin.saveData(settings);
}

export function getApiToken(plugin: Plugin, secretName: string): string | null {
	if (!secretName) return null;
	// @ts-expect-error - SecretStorage is a relatively new API and might not be in all type definitions yet
	return plugin.app.secretStorage.get(secretName);
}
