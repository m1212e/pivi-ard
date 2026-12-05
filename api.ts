// ARD's page-gateway API (api.ardmediathek.de), the JSON service behind
// ardmediathek.de: pages of teasers (home, editorials, search) and one item
// page per video carrying the streams (an HLS master per audio track and mp4
// fallbacks), the subtitles and the metadata. Everything here is public and
// anonymous: no account, no tokens, German public broadcasting.
//
// The endpoints and shapes were verified against the live API. Note that the
// item pages answer only without the `application/vnd.ard.api-v1+json` accept
// header (they 406 with it), so no request here sends one.
export class ApiError extends Error {}

const BASE = 'https://api.ardmediathek.de/page-gateway';

// Teaser types that open a playable item page. Everything else (series,
// editorials, compilations) opens a page of further teasers.
const PLAYABLE = new Set([
	'SINGLE',
	'EPISODE',
	'EXTRA_TRAILER',
	'INFINITE_SERIES',
	'EVENT_LIVESTREAM',
	'PERMANENT_LIVESTREAM'
]);

export type Teaser = {
	// The page this teaser opens, an item page for playable types and a
	// compilation page for the rest.
	href: string;
	id: string;
	title: string;
	// Short description, when the teaser carries one.
	description?: string;
	image?: string;
	// The broadcaster (WDR, SWR, ...) shown as the card's meta line.
	publisher?: string;
	playable: boolean;
	live: boolean;
};

export type Item = {
	title: string;
	showTitle?: string;
	description?: string;
	durationSeconds?: number;
	live: boolean;
	// HLS master playlists, one per audio track, with the height of the
	// highest variant listed in the master.
	streams: { url: string; height: number }[];
	subtitles: { language: string; url: string }[];
};

type TeaserRow = {
	id: string;
	longTitle?: string;
	mediumTitle?: string;
	title?: string;
	synopsis?: string;
	coreAssetType?: string;
	images?: Record<string, { src?: string }>;
	publicationService?: { name?: string };
	links?: { target?: { href?: string; title?: string } };
};

type PageWidget = {
	title?: string;
	type?: string;
	teasers?: TeaserRow[];
};

type StreamRow = {
	kind?: string;
	media?: { url?: string; mimeType?: string; maxHResolutionPx?: number }[];
};

type ItemWidget = {
	title?: string;
	synopsis?: string;
	show?: { title?: string };
	live?: boolean;
	mediaCollection?: {
		embedded?: {
			isGeoBlocked?: boolean;
			meta?: { durationSeconds?: number };
			streams?: StreamRow[];
			subtitles?: {
				languageCode?: string;
				sources?: { kind?: string; url?: string }[];
			}[];
		};
	};
};

function toTeaser(row: TeaserRow): Teaser {
	const href = row.links?.target?.href;
	const asset = row.coreAssetType;
	const playable = !!href && PLAYABLE.has(asset ?? '');
	return {
		href: href ?? '',
		id: row.id,
		title: row.mediumTitle || row.longTitle || row.title || row.links?.target?.title || '',
		description: row.synopsis,
		// The image URLs carry a {width} placeholder; 640 is a TV-sized card.
		image: row.images?.aspect16x9?.src?.replace('{width}', '640'),
		publisher: row.publicationService?.name,
		playable,
		live: asset === 'EVENT_LIVESTREAM' || asset === 'PERMANENT_LIVESTREAM'
	};
}

// A teaser without a target page cannot be opened at all; the screen drops it.
function teasersOf(page: { widgets?: PageWidget[] }): Teaser[] {
	return (page.widgets ?? [])
		.flatMap((widget) => widget.teasers ?? [])
		.filter((row) => row.links?.target?.href)
		.map(toTeaser);
}

async function getJson<T>(url: string): Promise<T> {
	const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
	if (!response.ok) throw new ApiError(`ARD answered ${response.status}`);
	return (await response.json()) as T;
}

export async function home(): Promise<{ shelves: { title: string; teasers: Teaser[] }[] }> {
	const page = await getJson<{ widgets?: PageWidget[] }>(`${BASE}/pages/ard/home?embedded=true`);
	const shelves = (page.widgets ?? [])
		.map((widget) => ({ title: widget.title ?? '', teasers: (widget.teasers ?? []).map(toTeaser) }))
		.filter((shelf) => shelf.teasers.length > 0);
	return { shelves };
}

export async function editorial(id: string): Promise<Teaser[]> {
	const page = await getJson<{ widgets?: PageWidget[] }>(`${BASE}/pages/ard/editorial/${id}?embedded=true`);
	return teasersOf(page);
}

export async function search(query: string): Promise<Teaser[]> {
	const url = `${BASE}/pages/ard/search?searchTerm=${encodeURIComponent(query)}&embedded=true`;
	const page = await getJson<{ widgets?: PageWidget[] }>(url);
	return teasersOf(page);
}

// A compilation page a non-playable teaser (a series, an editorial) opens.
export async function compilation(href: string): Promise<Teaser[]> {
	const page = await getJson<{ widgets?: PageWidget[] }>(href);
	return teasersOf(page);
}

type SubtitleRow = { languageCode?: string; sources?: { kind?: string; url?: string }[] };

function webvtt(subtitle: SubtitleRow): { language: string; url: string } | undefined {
	const webvttUrl = subtitle.sources?.find((source) => source.kind === 'webvtt')?.url;
	return webvttUrl ? { language: subtitle.languageCode ?? 'de', url: webvttUrl } : undefined;
}

export async function item(href: string): Promise<Item> {
	const page = await getJson<{ widgets?: ItemWidget[] }>(href);
	const widget = page.widgets?.[0];
	const embedded = widget?.mediaCollection?.embedded;
	if (!widget || !embedded) throw new ApiError('No playable item on this page');
	const streams = (embedded.streams ?? []).flatMap((stream) =>
		(stream.media ?? [])
			.filter((media) => media.mimeType === 'application/vnd.apple.mpegurl' && media.url)
			.map((media) => ({ url: media.url as string, height: media.maxHResolutionPx ?? 0 }))
	);
	const subtitles = (embedded.subtitles ?? [])
		.map(webvtt)
		.filter((track): track is { language: string; url: string } => !!track);
	return {
		title: widget.show?.title ? `${widget.show.title}: ${widget.title}` : (widget.title ?? ''),
		showTitle: widget.show?.title,
		description: widget.synopsis,
		durationSeconds: embedded.meta?.durationSeconds,
		live: !!widget.live,
		streams,
		subtitles
	};
}

// The heights of the variants an HLS master lists, so the player can offer a
// quality picker for them. ARD's masters carry absolute variant URLs.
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

export async function variantHeights(masterUrl: string): Promise<number[]> {
	const response = await fetch(masterUrl, { signal: AbortSignal.timeout(10_000) });
	if (!response.ok) throw new ApiError(`HLS master answered ${response.status}`);
	return variantHeightsOf(await response.text());
}
