// Parsing tested against responses recorded from the live API (fixtures/,
// trimmed), so a change in ARD's shapes shows up here and not on the TV.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	isAccessibleVersion,
	kindOfHref,
	parseItem,
	parsePage,
	parseTeasers,
	pickMp4,
	seasonHref,
	variantHeightsOf,
	withPage
} from './api';

function fixture(name: string) {
	return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
}

describe('parsePage', () => {
	const home = parsePage(fixture('home'));

	it('drops the site chrome: navigation, banners and region placeholders', () => {
		const titles = home.widgets.map((widget) => widget.title);
		expect(titles).not.toContain('Menü');
		expect(titles).not.toContain('Kinder unbesorgt schauen lassen?');
		expect(titles).not.toContain('Unsere Region');
		expect(titles).toContain('Unsere TV-Programme live');
	});

	it('drops teasers that leave the API, like links to another broadcaster', () => {
		const hrefs = home.widgets.flatMap((widget) => widget.teasers.map((teaser) => teaser.href));
		expect(hrefs.length).toBeGreaterThan(10);
		for (const href of hrefs) expect(href.startsWith('https://api.ardmediathek.de/page-gateway/')).toBe(true);
	});

	it('tells playable teasers from shows and pages by where they lead', () => {
		const teasers = home.widgets.flatMap((widget) => widget.teasers);
		const series = teasers.find((teaser) => teaser.title.startsWith('Westend Girl'));
		expect(series?.kind).toBe('show');
		const channel = teasers.find((teaser) => teaser.href.includes('/pages/br/home'));
		expect(channel?.kind).toBe('page');
		const live = teasers.find((teaser) => teaser.title === 'Das Erste');
		expect(live).toMatchObject({ kind: 'play', live: true });
		expect(live?.image).toContain('w=640');
	});

	it('lists each teaser once per widget', () => {
		for (const widget of home.widgets) {
			const hrefs = widget.teasers.map((teaser) => teaser.href);
			expect(new Set(hrefs).size).toBe(hrefs.length);
		}
	});

	it('reads a show page: seasons, trailer and the episodes widget', () => {
		const show = parsePage(fixture('grouping'));
		expect(show.title).toBe('Westend Girl');
		expect(show.description).toBeTruthy();
		expect(show.image).toContain('w=1280');
		expect(show.show?.seasons).toEqual(['1']);
		expect(show.show?.trailerHref && kindOfHref(show.show.trailerHref)).toBe('play');
		expect(show.show?.episodesHref).toContain('/widgets/wdr/asset/');
	});
});

describe('parseItem', () => {
	it('reads an on-demand video: HLS master, mp4 files by height, WebVTT', () => {
		const item = parseItem(fixture('item-ep'));
		expect(item.live).toBe(false);
		expect(item.durationSeconds).toBe(6086);
		expect(item.hls).toMatch(/^https:\/\/adaptive\.ndr\.de\/.*master\.m3u8$|\.csmil/);
		expect(item.mp4.map((file) => file.height)).toEqual([1080, 720, 540, 360]);
		expect(item.subtitles).toEqual([{ language: 'deu', url: expect.stringMatching(/\.vtt$/) }]);
		expect(item.publisher).toBe('NDR');
	});

	it('marks a channel livestream as live, without a duration', () => {
		const item = parseItem(fixture('item-live'));
		expect(item).toMatchObject({ live: true, title: 'tagesschau24' });
		expect(item.durationSeconds).toBeUndefined();
		expect(item.hls).toContain('master.m3u8');
	});

	it('knows when an event livestream starts', () => {
		const raw = fixture('item-event');
		raw.widgets[0].mediaCollection.embedded.live.availFromDateTime = '2099-01-01T18:00:00Z';
		const item = parseItem(raw);
		expect(item.live).toBe(true);
		expect(item.startsAt).toBe('2099-01-01T18:00:00Z');
	});

	it('refuses a page without media', () => {
		expect(() => parseItem({ widgets: [] })).toThrow();
	});
});

describe('search results', () => {
	it('parses shows and videos, and spots the accessible versions', () => {
		const raw = fixture('search');
		const shows = parseTeasers(raw.showResults);
		const videos = parseTeasers(raw.vodResults);
		expect(shows[0]?.kind).toBe('show');
		expect(videos.every((teaser) => teaser.kind === 'play')).toBe(true);
		const accessible = videos.filter(isAccessibleVersion).map((teaser) => teaser.title);
		expect(accessible).toEqual([
			'Mord ist die beste Medizin (2014) (Audiodeskription)',
			'Mord ist die beste Medizin (2014) (klare Sprache)'
		]);
	});
});

describe('urls', () => {
	const widget =
		'https://api.ardmediathek.de/page-gateway/widgets/wdr/asset/abc?pageNumber=0&pageSize=48&embedded=true&seasoned=false&seasonNumber=';

	it('pages a widget', () => {
		const url = new URL(withPage(widget, 3));
		expect(url.searchParams.get('pageNumber')).toBe('3');
		expect(url.searchParams.get('pageSize')).toBe('48');
	});

	it('picks a season', () => {
		const url = new URL(seasonHref(widget, '2'));
		expect(url.searchParams.get('seasoned')).toBe('true');
		expect(url.searchParams.get('seasonNumber')).toBe('2');
	});
});

describe('pickMp4', () => {
	const files = [
		{ url: 'https://x/1080.mp4', height: 1080 },
		{ url: 'https://x/720.mp4', height: 720 },
		{ url: 'https://x/360.mp4', height: 360 }
	];

	it('takes the tallest within the cap', () => {
		expect(pickMp4(files, 800)?.height).toBe(720);
		expect(pickMp4(files)?.height).toBe(1080);
	});

	it('falls back to the smallest when nothing fits', () => {
		expect(pickMp4(files, 240)?.height).toBe(360);
	});
});

describe('variantHeightsOf', () => {
	it('lists the heights of a master playlist', () => {
		const master = [
			'#EXTM3U',
			'#EXT-X-STREAM-INF:BANDWIDTH=580000,RESOLUTION=480x270',
			'https://cdn.example/270.m3u8',
			'#EXT-X-STREAM-INF:BANDWIDTH=1580000,RESOLUTION=640x360',
			'https://cdn.example/360.m3u8',
			'#EXT-X-STREAM-INF:BANDWIDTH=4080000,RESOLUTION=1280x720',
			'https://cdn.example/720.m3u8'
		].join('\n');
		expect(variantHeightsOf(master)).toEqual([270, 360, 720]);
	});

	it('drops audio-only variants without a resolution', () => {
		const master = [
			'#EXTM3U',
			'#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"',
			'https://cdn.example/audio.m3u8',
			'#EXT-X-STREAM-INF:BANDWIDTH=1580000,RESOLUTION=640x360',
			'https://cdn.example/360.m3u8'
		].join('\n');
		expect(variantHeightsOf(master)).toEqual([360]);
	});
});
