// ARD's page-gateway API (api.ardmediathek.de), the JSON service behind
// ardmediathek.de: pages of widgets (home, editorials, a broadcaster's home, a
// show), widgets of teasers that page on their own, search, and one item page
// per video carrying its streams (HLS and progressive mp4), subtitles and
// metadata. Everything here is public and anonymous: no account, no tokens.
//
// The endpoints and shapes were verified against the live API in December
// 2026. Item pages answer only without the `application/vnd.ard.api-v1+json`
// accept header (they 406 with it), so no request here sends one. Parsing is
// kept apart from fetching (the `parse*` functions) so it is tested against
// recorded responses in api.spec.ts.
export class ApiError extends Error {}

/** The server answered, with an error status. */
export class HttpError extends ApiError {}

const ORIGIN = 'https://api.ardmediathek.de';
const BASE = `${ORIGIN}/page-gateway`;
// The page size the mediathek's own web client asks widgets for.
export const PAGE_SIZE = 48;
// Image URLs carry a {width} placeholder; 640 is a TV-sized card, 1280 a hero.
const CARD_WIDTH = 640;
const HERO_WIDTH = 1280;

/** What selecting a teaser does: play its item page, or open a page of more teasers. */
export type TeaserKind = 'play' | 'show' | 'page';

export type Teaser = {
	// The page this teaser opens: an item page for `play`, a show (grouping)
	// page for `show`, and any other page of widgets for `page`.
	href: string;
	id: string;
	kind: TeaserKind;
	title: string;
	// The show an episode belongs to, when it isn't already the title.
	showTitle?: string;
	description?: string;
	image?: string;
	// The broadcaster (WDR, SWR, ...).
	publisher?: string;
	durationSeconds?: number;
	// A livestream: a channel that is always on, or an event.
	live: boolean;
	// An event livestream that has not started yet, ISO time.
	startsAt?: string;
	broadcastedOn?: string;
};

export type Widget = {
	title: string;
	teasers: Teaser[];
	// The widget's own URL, which pages through all of its teasers, set when
	// it holds more than the page carried.
	moreHref?: string;
	total: number;
};

export type Page = {
	title: string;
	description?: string;
	image?: string;
	widgets: Widget[];
	// A show page's extras.
	show?: ShowInfo;
};

export type ShowInfo = {
	// The season numbers, in order, when the show is split into seasons.
	seasons: string[];
	trailerHref?: string;
	// The episodes widget's URL, with the season left to fill in.
	episodesHref?: string;
	publisher?: string;
};

export type Item = {
	title: string;
	showTitle?: string;
	publisher?: string;
	description?: string;
	image?: string;
	durationSeconds?: number;
	live: boolean;
	// When an event livestream starts, ISO time, set while it hasn't.
	startsAt?: string;
	geoBlocked: boolean;
	// The main HLS master (all qualities in one), when there is one.
	hls?: string;
	// Progressive mp4 files, one per height, highest first.
	mp4: { url: string; height: number }[];
	subtitles: { language: string; url: string }[];
};

// --- raw shapes ------------------------------------------------------------

type Images = Record<string, { src?: string } | undefined>;

type RawTeaser = {
	id?: string;
	type?: string;
	coreAssetType?: string;
	longTitle?: string;
	mediumTitle?: string;
	shortTitle?: string;
	title?: string;
	synopsis?: string;
	duration?: number;
	broadcastedOn?: string;
	images?: Images;
	publicationService?: { name?: string };
	show?: { title?: string } | null;
	links?: { target?: { href?: string; title?: string } };
};

type RawWidget = {
	type?: string;
	title?: string;
	teasers?: RawTeaser[];
	pagination?: { pageNumber?: number; pageSize?: number; totalElements?: number } | null;
	links?: { self?: { href?: string } };
};

type RawPage = {
	title?: string;
	synopsis?: string;
	coreAssetType?: string;
	images?: Images;
	image?: { src?: string };
	publicationService?: { name?: string };
	trailer?: { links?: { target?: { href?: string } } } | null;
	widgets?: RawWidget[];
};

type RawMedia = {
	url?: string;
	mimeType?: string;
	maxVResolutionPx?: number;
	audios?: { kind?: string; languageCode?: string }[];
};

type RawItemWidget = {
	type?: string;
	title?: string;
	synopsis?: string;
	broadcastedOn?: string;
	image?: { src?: string };
	show?: { title?: string } | null;
	publicationService?: { name?: string } | null;
	mediaCollection?: {
		embedded?: {
			isGeoBlocked?: boolean;
			meta?: { durationSeconds?: number; seriesTitle?: string };
			live?: { availFromDateTime?: string } | null;
			streams?: { kind?: string; media?: RawMedia[] }[];
			subtitles?: { languageCode?: string; sources?: { kind?: string; url?: string }[] }[];
		};
	} | null;
};

// --- parsing ---------------------------------------------------------------

const LIVE_TYPES = new Set(['EVENT_LIVESTREAM', 'PERMANENT_LIVESTREAM']);
// Widgets that are the site's own chrome, not something to watch.
const SKIPPED_WIDGETS = new Set(['navigation', 'top_navigation', 'banner', 'region_gridlist']);

function image(images: Images | undefined, width: number): string | undefined {
	const src = images?.aspect16x9?.src ?? images?.['16x9']?.src;
	return src?.replace('{width}', String(width));
}

/** The kind of page a URL opens, from its path. */
export function kindOfHref(href: string): TeaserKind {
	if (/\/pages\/[^/]+\/item\//.test(href)) return 'play';
	if (/\/pages\/[^/]+\/grouping\//.test(href)) return 'show';
	return 'page';
}

/**
 * One teaser, or nothing for one that can't be opened inside the app: one
 * without a target, a link off the API (another broadcaster's site, the ARD
 * account page) or one the app can't render.
 */
export function parseTeaser(row: RawTeaser): Teaser | undefined {
	const href = row.links?.target?.href;
	if (!href || !href.startsWith(`${BASE}/`) || href.includes('{')) return undefined;
	const kind = kindOfHref(href);
	const title = (row.mediumTitle || row.longTitle || row.shortTitle || row.title || row.links?.target?.title || '').trim();
	if (!title) return undefined;
	const live = LIVE_TYPES.has(row.coreAssetType ?? '');
	const showTitle = row.show?.title?.trim();
	const startsAt =
		row.coreAssetType === 'EVENT_LIVESTREAM' && row.broadcastedOn && Date.parse(row.broadcastedOn) > Date.now()
			? row.broadcastedOn
			: undefined;
	return {
		href,
		id: row.id ?? href,
		kind,
		title,
		...(showTitle && showTitle !== title ? { showTitle } : {}),
		...(row.synopsis ? { description: row.synopsis } : {}),
		...(image(row.images, CARD_WIDTH) ? { image: image(row.images, CARD_WIDTH) } : {}),
		...(row.publicationService?.name ? { publisher: row.publicationService.name } : {}),
		...(row.duration ? { durationSeconds: row.duration } : {}),
		...(row.broadcastedOn ? { broadcastedOn: row.broadcastedOn } : {}),
		...(startsAt ? { startsAt } : {}),
		live
	};
}

// The same video offered again with audio description, sign language or in
// plain language: listed right next to the original in shows and search,
// where it would double every row.
const ACCESSIBLE_VERSION = /\((Audiodeskription|mit Gebärdensprache|Gebärdensprache|klare Sprache)\)\s*$/i;

export function isAccessibleVersion(teaser: Teaser): boolean {
	return ACCESSIBLE_VERSION.test(teaser.title);
}

export function parseTeasers(rows: RawTeaser[] | undefined): Teaser[] {
	const seen = new Set<string>();
	const teasers: Teaser[] = [];
	for (const row of rows ?? []) {
		const teaser = parseTeaser(row);
		if (!teaser || seen.has(teaser.href)) continue;
		seen.add(teaser.href);
		teasers.push(teaser);
	}
	return teasers;
}

export function parseWidget(raw: RawWidget): Widget {
	const teasers = parseTeasers(raw.teasers);
	const total = raw.pagination?.totalElements ?? teasers.length;
	const self = raw.links?.self?.href;
	const canPage = !!self && self.startsWith(`${BASE}/widgets/`) && !self.includes('{');
	return {
		title: (raw.title ?? '').trim(),
		teasers,
		total,
		...(canPage && total > (raw.teasers?.length ?? 0) ? { moreHref: self } : {})
	};
}

export function parsePage(raw: RawPage): Page {
	const widgets = (raw.widgets ?? [])
		.filter((widget) => !SKIPPED_WIDGETS.has(widget.type ?? ''))
		.map(parseWidget)
		.filter((widget) => widget.teasers.length > 0);
	const page: Page = {
		title: (raw.title ?? '').trim(),
		widgets,
		...(raw.synopsis ? { description: raw.synopsis } : {}),
		...(image(raw.images, HERO_WIDTH) ? { image: image(raw.images, HERO_WIDTH) } : {})
	};
	if (raw.coreAssetType && raw.widgets?.some((widget) => /\/widgets\/[^/]+\/asset\//.test(widget.links?.self?.href ?? ''))) {
		page.show = parseShowInfo(raw);
	}
	return page;
}

function parseShowInfo(raw: RawPage): ShowInfo {
	const episodes = raw.widgets?.find((widget) => /\/widgets\/[^/]+\/asset\//.test(widget.links?.self?.href ?? ''));
	const firstTeaser = episodes?.teasers?.[0] as (RawTeaser & { show?: { availableSeasons?: string[] | null } }) | undefined;
	const seasons = (firstTeaser?.show?.availableSeasons ?? []).filter((season) => /^\d+$/.test(season));
	seasons.sort((a, b) => Number(a) - Number(b));
	const trailer = raw.trailer?.links?.target?.href;
	return {
		seasons,
		...(trailer && kindOfHref(trailer) === 'play' ? { trailerHref: trailer } : {}),
		...(episodes?.links?.self?.href ? { episodesHref: episodes.links.self.href } : {}),
		...(raw.publicationService?.name ? { publisher: raw.publicationService.name } : {})
	};
}

/** A widget URL with its page (and size) swapped in. */
export function withPage(href: string, pageNumber: number, pageSize = PAGE_SIZE): string {
	const url = new URL(href);
	url.searchParams.set('pageNumber', String(pageNumber));
	url.searchParams.set('pageSize', String(pageSize));
	url.searchParams.set('embedded', 'true');
	return url.toString();
}

/** The episodes widget of one season, oldest episode first. */
export function seasonHref(episodesHref: string, season: string): string {
	const url = new URL(episodesHref);
	url.searchParams.set('seasoned', 'true');
	url.searchParams.set('seasonNumber', season);
	url.searchParams.set('pageNumber', '0');
	url.searchParams.set('pageSize', String(PAGE_SIZE));
	return url.toString();
}

function isHls(media: RawMedia): boolean {
	return media.mimeType === 'application/vnd.apple.mpegurl';
}

// Audio description is a separate media entry of the same stream, as is the
// original version. Plain German first, then whatever there is.
function isStandardAudio(media: RawMedia): boolean {
	const audios = media.audios ?? [];
	return audios.length === 0 || audios.some((audio) => (audio.kind ?? 'standard') === 'standard');
}

export function parseItem(raw: { widgets?: RawItemWidget[] }): Item {
	const widget = raw.widgets?.[0];
	const embedded = widget?.mediaCollection?.embedded;
	if (!widget || !embedded) throw new ApiError('No playable item on this page');
	// The main stream; a sign-language version is its own stream next to it.
	const streams = embedded.streams ?? [];
	const stream = streams.find((candidate) => (candidate.kind ?? 'main') === 'main') ?? streams[0];
	const media = (stream?.media ?? []).filter((entry) => !!entry.url?.startsWith('https://'));
	const preferred = media.filter(isStandardAudio);
	const pool = preferred.length > 0 ? preferred : media;
	const hls = pool.find(isHls)?.url;
	const mp4 = pool
		.filter((entry) => entry.mimeType === 'video/mp4')
		.map((entry) => ({ url: entry.url as string, height: entry.maxVResolutionPx ?? 0 }))
		.sort((a, b) => b.height - a.height);
	const subtitles = (embedded.subtitles ?? []).flatMap((subtitle) => {
		const url = subtitle.sources?.find((source) => source.kind === 'webvtt')?.url;
		return url ? [{ language: subtitle.languageCode ?? 'deu', url }] : [];
	});
	const live = widget.type === 'player_live' || !!embedded.live;
	const availFrom = embedded.live?.availFromDateTime;
	const showTitle = widget.show?.title?.trim() || undefined;
	const title = (widget.title ?? '').trim();
	return {
		title: showTitle && showTitle !== title && !live ? `${showTitle}: ${title}` : title,
		...(showTitle ? { showTitle } : {}),
		...(widget.publicationService?.name ? { publisher: widget.publicationService.name } : {}),
		...(widget.synopsis ? { description: widget.synopsis } : {}),
		...(widget.image?.src ? { image: widget.image.src.replace('{width}', String(CARD_WIDTH)) } : {}),
		...(embedded.meta?.durationSeconds && !live ? { durationSeconds: embedded.meta.durationSeconds } : {}),
		live,
		...(availFrom && Date.parse(availFrom) > Date.now() ? { startsAt: availFrom } : {}),
		geoBlocked: !!embedded.isGeoBlocked,
		...(hls ? { hls } : {}),
		mp4,
		subtitles
	};
}

/** The mp4 to play for a height cap: the tallest within it, else the smallest. */
export function pickMp4(files: Item['mp4'], maxHeight?: number): Item['mp4'][number] | undefined {
	if (!maxHeight) return files[0];
	return files.find((file) => file.height <= maxHeight) ?? files[files.length - 1];
}

// The heights of the variants an HLS master lists, so the player can offer a
// quality picker for them.
export function variantHeightsOf(playlist: string): number[] {
	const heights: number[] = [];
	const lines = playlist.split('\n');
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]?.startsWith('#EXT-X-STREAM-INF')) {
			const resolution = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i] ?? '');
			const height = resolution ? Number(resolution[2]) : 0;
			// The URI follows on the next line; a variant without a height
			// (an audio-only stream) stays out of the picker.
			if (height > 0 && lines[i + 1]?.trim()) heights.push(height);
		}
	}
	return [...new Set(heights)].sort((a, b) => a - b);
}

// --- fetching --------------------------------------------------------------

async function getJson<T>(url: string, timeoutMs = 15_000): Promise<T> {
	if (!url.startsWith(`${ORIGIN}/`)) throw new ApiError('Not an ARD Mediathek URL');
	const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
	if (!response.ok) throw new HttpError(`ARD answered ${response.status}`);
	return (await response.json()) as T;
}

export const homeHref = `${BASE}/pages/ard/home?embedded=true`;

export function editorialHref(id: string): string {
	return `${BASE}/pages/ard/editorial/${encodeURIComponent(id)}?embedded=true`;
}

/** Any page of widgets: home, an editorial, a compilation, a broadcaster's home, a show. */
export async function page(href: string): Promise<Page> {
	return parsePage(await getJson<RawPage>(href));
}

/** One page of a widget's teasers. */
export async function widgetPage(href: string, pageNumber: number): Promise<{ teasers: Teaser[]; total: number }> {
	const raw = await getJson<RawWidget>(withPage(href, pageNumber));
	const widget = parseWidget(raw);
	return { teasers: widget.teasers, total: widget.total };
}

export type SearchResults = { shows: Teaser[]; showTotal: number; videos: Teaser[]; videoTotal: number };

export async function search(query: string): Promise<SearchResults> {
	const url = `${BASE}/pages/ard/search?searchString=${encodeURIComponent(query)}&embedded=true`;
	const raw = await getJson<{
		showResults?: RawTeaser[];
		showTotal?: number;
		vodResults?: RawTeaser[];
		vodTotal?: number;
	}>(url);
	return {
		shows: parseTeasers(raw.showResults),
		showTotal: raw.showTotal ?? 0,
		videos: parseTeasers(raw.vodResults),
		videoTotal: raw.vodTotal ?? 0
	};
}

// The search page's video results, as a widget that pages.
export function searchVideosHref(query: string): string {
	return `${BASE}/widgets/ard/search/vod?searchString=${encodeURIComponent(query)}&pageNumber=0&pageSize=${PAGE_SIZE}`;
}

/** Show titles the mediathek suggests for a half-typed query. */
export async function suggestions(query: string): Promise<string[]> {
	const url = `${ORIGIN}/search-system/search/suggestions?query=${encodeURIComponent(query)}&platform=MEDIA_THEK`;
	const rows = await getJson<{ title?: string }[]>(url, 5_000);
	return [...new Set(rows.map((row) => row.title?.trim() ?? '').filter(Boolean))].slice(0, 8);
}

/** The id in an item or show page URL, which the account's lists key on. */
export function idOfHref(href: string): string | undefined {
	return /\/(?:item|grouping)\/([^/?]+)/.exec(href)?.[1];
}

export function itemHref(id: string): string {
	return `${BASE}/pages/ard/item/${encodeURIComponent(id)}?embedded=true`;
}

export function showHref(id: string): string {
	return `${BASE}/pages/ard/grouping/${encodeURIComponent(id)}?embedded=true`;
}

/** The teaser of one video or show by its id, as the account's lists name them. */
export async function teaserById(id: string, kind: 'item' | 'grouping'): Promise<Teaser | undefined> {
	const raw = await getJson<RawTeaser>(`${BASE}/teasers/ard/${kind === 'item' ? 'items' : 'groupings'}/${encodeURIComponent(id)}?embedded=true`);
	return parseTeaser(raw);
}

export async function item(href: string): Promise<Item> {
	return parseItem(await getJson<{ widgets?: RawItemWidget[] }>(href));
}

export async function variantHeights(masterUrl: string): Promise<number[]> {
	const response = await fetch(masterUrl, { signal: AbortSignal.timeout(8_000) });
	if (!response.ok) throw new HttpError(`HLS master answered ${response.status}`);
	return variantHeightsOf(await response.text());
}
