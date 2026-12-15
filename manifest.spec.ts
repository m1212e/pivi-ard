import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { appManifestSchema, domainsAllow } from '@pivi/sdk/manifest';

// The manifest ships as an image label and the host refuses an image whose
// label doesn't validate, so a typo here is an uninstallable app.
describe('the ARD Mediathek app manifest', () => {
	const manifest = appManifestSchema.parse(JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8')));

	it('validates against the schema the host uses', () => {
		expect(manifest.id).toBe('ard');
	});

	it('declares what the app actually does', () => {
		expect(manifest.features).toEqual(['dashboard', 'screen', 'playback']);
		expect(manifest.entryScreenId).toBe('browse');
	});

	it('asks for storage, where history and saved shows live', () => {
		expect(manifest.permissions).toEqual(['network', 'storage']);
	});

	// Hosts the mediathek's item pages (and the HLS masters' redirects) were
	// seen to use in December 2026: every broadcaster runs its own CDN names.
	const SEEN_HOSTS = [
		'api.ardmediathek.de',
		'sportschau-progressive.ard-mcdn.de',
		'ctv-videos.daserste.de',
		'universal-vod.daserste.de',
		'cdn-storage.br.de',
		'mcdn.br.de',
		'wdradaptiv-vh.akamaihd.net',
		'wdrmedien-a.akamaihd.net',
		'adaptive.ndr.de',
		'mcdn.ndr.de',
		'vod.unified.mdr.de',
		'av-adaptive.swr.de',
		'mcdn.swr.de',
		'adaptive.tagesschau.de',
		'tagesschau-live.ard-mcdn.de',
		'tagesschau.akamaized.net',
		'mcdn-one.ard.de',
		'rbbvod.akamaized.net',
		'zdf-hls-19.akamaized.net',
		'manifest-arte.akamaized.net',
		'kikahls.akamaized.net'
	];

	it('allows every host the streams come from', () => {
		const domains = manifest.network?.domains ?? [];
		expect(SEEN_HOSTS.filter((host) => !domainsAllow(domains, host))).toEqual([]);
	});
});
