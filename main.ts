// Entry point of the ARD Mediathek app: speaks the host protocol over
// stdin/stdout (see @pivi/sdk/protocol.ts). Pages, shows, search and the item
// pages behind playback come from ARD's page-gateway API (api.ts); what the
// viewer played and saved is kept on the box (library.ts).
//
// The screen is one `browse` screen: a sidebar of sections and a main area
// that shows the section, or whatever was opened from it (a show, a page of
// shelves, the full grid behind a shelf) on a stack that "Back" walks down.
// A playable card's session id is its item page URL, which resolveStream
// loads live, so a stream URL is never stale.
import type { HomeCard } from '@pivi/sdk/dashboard';
import type { HostIcon } from '@pivi/sdk/icons';
import type { UiNode } from '@pivi/sdk/ui';
import { defineApp } from '@pivi/sdk/app';
import {
	editorialHref,
	homeHref,
	isAccessibleVersion,
	item,
	page,
	pickMp4,
	search,
	searchVideosHref,
	seasonHref,
	suggestions,
	variantHeights,
	widgetPage,
	type Page,
	type SearchResults,
	type Teaser,
	type Widget,
	HttpError
} from './api';
import {
	clearHistory,
	history,
	isShowSaved,
	loadLibrary,
	recentSearches,
	rememberPlayed,
	rememberSearch,
	savedShows,
	toggleShow,
	type SavedEntry
} from './library';
import { stringsFor, type Strings } from './strings';

const SCREEN_ID = 'browse';
const SIDEBAR_WIDTH = '15rem';
const DASHBOARD_CARDS = 15;
const DASHBOARD_HISTORY = 5;
const SKELETONS = 6;
// Pages change through the day; a page younger than this is shown from memory.
const PAGE_TTL_MS = 10 * 60_000;
const ACTIVATE_RETRY_MS = 15_000;

function log(level: 'info' | 'warn' | 'error', message: string) {
	console.error(`[${level}] ${message}`);
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// --- sections ----------------------------------------------------------------

type SectionId =
	| 'home'
	| 'live'
	| 'filme'
	| 'serien'
	| 'dokus'
	| 'sport'
	| 'kinder'
	| 'nachrichten'
	| 'channels'
	| 'saved'
	| 'history'
	| 'search';

type Section = { id: SectionId; label: (s: Strings) => string; icon: HostIcon; href?: string };

const BROWSE: Section[] = [
	{ id: 'home', label: (s) => s.home, icon: 'home', href: homeHref },
	{ id: 'live', label: (s) => s.live, icon: 'radio' },
	{ id: 'filme', label: (s) => s.movies, icon: 'film', href: editorialHref('filme') },
	{ id: 'serien', label: (s) => s.series, icon: 'tv', href: editorialHref('serien') },
	{ id: 'dokus', label: (s) => s.docs, icon: 'compass', href: editorialHref('dokus') },
	{ id: 'sport', label: (s) => s.sport, icon: 'trophy', href: editorialHref('sport') },
	{ id: 'kinder', label: (s) => s.kids, icon: 'sparkles', href: editorialHref('kinderfamilie') },
	{ id: 'nachrichten', label: (s) => s.news, icon: 'globe', href: editorialHref('tagesschau') },
	{ id: 'channels', label: (s) => s.channels, icon: 'grid' }
];

const MINE: Section[] = [
	{ id: 'saved', label: (s) => s.savedShows, icon: 'bookmark' },
	{ id: 'history', label: (s) => s.history, icon: 'history' }
];

// The broadcasters with a mediathek of their own (pages/<partner>/home).
const CHANNELS: { partner: string; name: string }[] = [
	{ partner: 'daserste', name: 'Das Erste' },
	{ partner: 'br', name: 'BR' },
	{ partner: 'hr', name: 'hr' },
	{ partner: 'mdr', name: 'MDR' },
	{ partner: 'ndr', name: 'NDR' },
	{ partner: 'radiobremen', name: 'Radio Bremen' },
	{ partner: 'rbb', name: 'rbb' },
	{ partner: 'sr', name: 'SR' },
	{ partner: 'swr', name: 'SWR' },
	{ partner: 'wdr', name: 'WDR' },
	{ partner: 'one', name: 'ONE' },
	{ partner: 'alpha', name: 'ARD alpha' },
	{ partner: 'tagesschau24', name: 'tagesschau24' },
	{ partner: 'kika', name: 'KiKA' },
	{ partner: 'phoenix', name: 'phoenix' },
	{ partner: 'arte', name: 'arte' },
	{ partner: '3sat', name: '3sat' },
	{ partner: 'funk', name: 'funk' }
];

function channelHref(partner: string): string {
	return `https://api.ardmediathek.de/page-gateway/pages/${partner}/home?embedded=true`;
}

// --- state -------------------------------------------------------------------

type View =
	| { type: 'page'; href: string; title: string }
	| { type: 'show'; href: string; title: string }
	| { type: 'grid'; href: string; title: string };

let section: SectionId = 'home';
// What was opened on top of the section, innermost last.
let stack: View[] = [];

type Loaded<T> = { value: T; at: number };
const pages = new Map<string, Loaded<Page>>();

// A grid that pages through a widget URL, page by page.
type Grid = { teasers: Teaser[]; total: number; nextPage: number; done: boolean };
const grids = new Map<string, Grid>();
// The season a show page shows, by show URL.
const seasons = new Map<string, string>();

// Keys that are loading or last failed: a page URL or `grid:<url>`.
const loading = new Set<string>();
const failed = new Set<string>();

let searchState: { query: string; results?: SearchResults } | undefined;
// Set from the first keystroke until a search runs or something else opens.
let typing: { text: string; results?: SearchResults } | undefined;
let keyboardSuggestions: string[] = [];

// Event ids stay short and stable: every teaser and widget on screen gets a
// number, and the event carries that instead of a URL.
const teaserIds = new Map<string, number>();
const teaserById = new Map<number, Teaser>();
const widgetIds = new Map<string, number>();
const widgetById = new Map<number, { href: string; title: string }>();

function teaserRef(teaser: Teaser): number {
	let id = teaserIds.get(teaser.href);
	if (id === undefined) {
		id = teaserIds.size + 1;
		teaserIds.set(teaser.href, id);
	}
	teaserById.set(id, teaser);
	return id;
}

function widgetRef(href: string, title: string): number {
	let id = widgetIds.get(href);
	if (id === undefined) {
		id = widgetIds.size + 1;
		widgetIds.set(href, id);
	}
	widgetById.set(id, { href, title });
	return id;
}

// --- formatting --------------------------------------------------------------

let s: Strings = stringsFor('en');

function duration(seconds: number | undefined): string | undefined {
	if (!seconds || seconds < 1) return undefined;
	const minutes = Math.max(1, Math.round(seconds / 60));
	return minutes < 60 ? s.minutes(minutes) : s.hours(Math.floor(minutes / 60), minutes % 60);
}

function berlin(options: Intl.DateTimeFormatOptions, date: Date): string {
	return new Intl.DateTimeFormat(app.locale, { timeZone: 'Europe/Berlin', ...options }).format(date);
}

function dayKey(date: Date): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(date);
}

// "today at 17:25", "tomorrow at 9:00", or a date.
function when(iso: string): string {
	const date = new Date(iso);
	const time = berlin({ hour: 'numeric', minute: '2-digit' }, date);
	const now = new Date();
	const tomorrow = new Date(now.getTime() + 86_400_000);
	const day =
		dayKey(date) === dayKey(now)
			? s.today
			: dayKey(date) === dayKey(tomorrow)
				? s.tomorrow
				: berlin({ weekday: 'short', day: 'numeric', month: 'short' }, date);
	return s.at(day, time);
}

function shortDate(iso: string | undefined): string | undefined {
	if (!iso) return undefined;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime()) || date.getTime() > Date.now()) return undefined;
	return berlin({ day: 'numeric', month: 'short', year: 'numeric' }, date);
}

function badgeOf(teaser: Teaser): string | undefined {
	if (teaser.startsAt) return s.startsAt(berlin({ hour: 'numeric', minute: '2-digit' }, new Date(teaser.startsAt)));
	if (teaser.live) return s.liveBadge;
	return duration(teaser.durationSeconds);
}

// The show an episode belongs to, unless the title already starts with it.
function showOf(teaser: { title: string; showTitle?: string }): string | undefined {
	const show = teaser.showTitle;
	const plain = (text: string) => text.toLocaleLowerCase('de').replace(/[^\p{L}\p{N}]+/gu, '');
	return show && !plain(teaser.title).startsWith(plain(show)) ? show : undefined;
}

function metaOf(teaser: Teaser): string {
	const parts = [showOf(teaser) ?? teaser.publisher];
	if (teaser.kind === 'play' && !teaser.live) parts.push(shortDate(teaser.broadcastedOn));
	return parts.filter(Boolean).join(' · ');
}

// --- cards ---------------------------------------------------------------------

function teaserCard(teaser: Teaser, context?: string): UiNode {
	const badge = badgeOf(teaser);
	const base = {
		type: 'mediaCard' as const,
		title: teaser.title,
		meta: metaOf(teaser),
		image: teaser.image ?? '',
		...(badge ? { badge } : {})
	};
	if (teaser.kind === 'play') {
		return { ...base, action: { type: 'session', sessionId: teaser.href, ...(context ? { context } : {}) } };
	}
	return { ...base, stacked: true, onSelect: `open:${teaserRef(teaser)}` };
}

function savedCard(entry: SavedEntry, kind: 'play' | 'show'): UiNode {
	return teaserCard({
		href: entry.href,
		id: entry.href,
		kind,
		title: entry.title,
		live: !!entry.live,
		...(entry.subtitle ? (kind === 'play' ? { showTitle: entry.subtitle } : { publisher: entry.subtitle }) : {}),
		...(entry.image ? { image: entry.image } : {})
	});
}

// The card at the end of a shelf that opens all of it as a grid.
function seeAllCard(widget: Widget): UiNode | undefined {
	if (!widget.moreHref) return undefined;
	return {
		type: 'mediaCard',
		title: s.seeAll(widget.total),
		meta: widget.title,
		image: widget.teasers[0]?.image ?? '',
		stacked: true,
		onSelect: `grid:${widgetRef(widget.moreHref, widget.title)}`
	};
}

function shelf(widget: Widget, title = widget.title): UiNode {
	const more = seeAllCard(widget);
	return {
		type: 'shelf',
		title: title || ' ',
		children: [...widget.teasers.map((teaser) => teaserCard(teaser)), ...(more ? [more] : [])]
	};
}

function cardGrid(cards: UiNode[], title?: string, moreEvent?: string): UiNode {
	return {
		type: 'container',
		direction: 'row',
		wrap: true,
		...(title ? { title } : {}),
		...(moreEvent ? { onReachEnd: moreEvent } : {}),
		children: [...cards, ...(moreEvent ? Array.from({ length: SKELETONS }, (): UiNode => ({ type: 'skeleton' })) : [])]
	};
}

function skeletonGrid(title?: string): UiNode {
	return {
		type: 'container',
		direction: 'row',
		wrap: true,
		...(title ? { title } : {}),
		children: Array.from({ length: SKELETONS * 2 }, (): UiNode => ({ type: 'skeleton' }))
	};
}

function statusMessage(text: string, retry = false, icon: HostIcon = 'tv'): UiNode {
	return {
		type: 'container',
		direction: 'column',
		center: true,
		children: [
			{ type: 'icon', path: icon, size: 'large' },
			{ type: 'text', value: text, variant: 'headline' },
			...(retry ? [{ type: 'button', label: s.tryAgain, size: 'lg', variant: 'solid', onSelect: 'retry' } as UiNode] : [])
		]
	};
}

function pendingView(key: string, title?: string): UiNode {
	return failed.has(key) ? statusMessage(s.loadError, true, 'alert') : skeletonGrid(title);
}

function backRow(): UiNode {
	return {
		type: 'container',
		direction: 'row',
		children: [{ type: 'button', label: s.back, icon: 'arrow-left', variant: 'soft', size: 'md', onSelect: 'back' }]
	};
}

// --- views ---------------------------------------------------------------------

function freshPage(href: string): Page | undefined {
	return pages.get(href)?.value;
}

// A page of widgets: the first playable teaser of a page that leads with a
// stage becomes the hero, every widget a shelf.
function pageView(href: string, withHero: boolean): UiNode {
	const loaded = freshPage(href);
	if (!loaded) return pendingView(href);
	if (loaded.widgets.length === 0) return statusMessage(s.nothingHere);
	const lead = withHero ? loaded.widgets[0]?.teasers.find((teaser) => teaser.kind === 'play' && teaser.image) : undefined;
	const hero: UiNode[] = lead
		? [
				{
					type: 'hero',
					title: lead.title,
					description: lead.description ?? lead.showTitle ?? '',
					image: lead.image,
					source: lead.publisher ?? 'ARD',
					...(badgeOf(lead) ? { badge: badgeOf(lead) } : {}),
					action: { type: 'session', sessionId: lead.href }
				}
			]
		: [];
	return { type: 'container', direction: 'column', children: [...hero, ...loaded.widgets.map((widget) => shelf(widget))] };
}

function gridView(href: string, title: string, options: { context?: string; hideAccessible?: boolean } = {}): UiNode {
	const grid = grids.get(href);
	if (!grid) return pendingView(`grid:${href}`, title);
	const teasers = options.hideAccessible ? grid.teasers.filter((teaser) => !isAccessibleVersion(teaser)) : grid.teasers;
	if (teasers.length === 0 && grid.done) return statusMessage(s.nothingHere);
	const more = !grid.done && !failed.has(`grid:${href}`) ? `more:${widgetRef(href, title)}` : undefined;
	return cardGrid(
		teasers.map((teaser) => teaserCard(teaser, options.context)),
		title,
		more
	);
}

function liveTeasers(): Teaser[] | undefined {
	const home = freshPage(homeHref);
	if (!home) return undefined;
	// The shelf of every channel first, so a channel is named the way it names
	// itself there ("Das Erste", not "Das Erste im Livestream").
	const liveCount = (widget: Widget) => widget.teasers.filter((teaser) => teaser.live).length;
	const widgets = [...home.widgets].sort((a, b) => liveCount(b) - liveCount(a));
	const seen = new Set<string>();
	const channels: Teaser[] = [];
	const events: Teaser[] = [];
	for (const teaser of widgets.flatMap((widget) => widget.teasers)) {
		if (teaser.kind !== 'play' || !teaser.live || seen.has(teaser.href)) continue;
		seen.add(teaser.href);
		(teaser.startsAt ? events : channels).push(teaser);
	}
	// Events (a match, a concert) that start later come after the channels.
	return [...channels, ...events];
}

function liveView(): UiNode {
	const live = liveTeasers();
	if (!live) return pendingView(homeHref);
	if (live.length === 0) return statusMessage(s.nothingHere, false, 'radio');
	return cardGrid(live.map((teaser) => teaserCard(teaser)), s.liveHint);
}

function channelsView(): UiNode {
	return {
		type: 'container',
		direction: 'column',
		title: s.channelsHint,
		children: [
			{
				type: 'container',
				direction: 'row',
				wrap: true,
				children: CHANNELS.map(
					(channel): UiNode => ({
						type: 'button',
						label: channel.name,
						icon: 'tv',
						size: 'lg',
						variant: 'soft',
						onSelect: `channel:${channel.partner}`
					})
				)
			}
		]
	};
}

function savedView(): UiNode {
	const shows = savedShows();
	if (shows.length === 0) return statusMessage(s.noSavedShows, false, 'bookmark');
	return cardGrid(shows.map((entry) => savedCard(entry, 'show')), s.savedShows);
}

function historyView(): UiNode {
	const played = history();
	if (played.length === 0) return statusMessage(s.noHistory, false, 'history');
	return {
		type: 'container',
		direction: 'column',
		children: [
			{
				type: 'container',
				direction: 'row',
				children: [{ type: 'button', label: s.clearHistory, icon: 'x', variant: 'soft', size: 'md', onSelect: 'clearHistory' }]
			},
			cardGrid(played.map((entry) => savedCard(entry, 'play')), s.history)
		]
	};
}

function searchResultsView(query: string, results: SearchResults | undefined, live: boolean): UiNode {
	if (!results) return live ? skeletonGrid(s.resultsFor(query)) : pendingView('search', s.resultsFor(query));
	const shows = results.shows;
	const videosHref = searchVideosHref(query);
	const grid = grids.get(videosHref);
	const videos = (grid?.teasers ?? results.videos).filter((teaser) => !isAccessibleVersion(teaser));
	if (shows.length === 0 && videos.length === 0) return statusMessage(s.noResults(query), false, 'search');
	const children: UiNode[] = [];
	if (shows.length > 0) {
		children.push({ type: 'shelf', title: s.showsHeading, children: shows.map((teaser) => teaserCard(teaser)) });
	}
	if (videos.length > 0) {
		// Live results show the first page only; a submitted search pages on.
		const more = !live && results.videoTotal > (grid?.teasers.length ?? results.videos.length) && !grid?.done
			? `more:${widgetRef(videosHref, s.videosHeading)}`
			: undefined;
		children.push(cardGrid(videos.map((teaser) => teaserCard(teaser)), s.videosHeading, more));
	}
	return { type: 'container', direction: 'column', title: s.resultsFor(query), children };
}

function recentView(): UiNode {
	const recent = recentSearches();
	if (recent.length === 0) return statusMessage(s.typeToSearch, false, 'search');
	return {
		type: 'container',
		direction: 'column',
		title: s.recentSearches,
		children: recent.map((query, i): UiNode => ({ type: 'button', label: query, icon: 'history', onSelect: `recent:${i}` }))
	};
}

function searchView(): UiNode {
	if (typing) return typing.text ? searchResultsView(typing.text, typing.results, true) : recentView();
	if (!searchState) return recentView();
	return searchResultsView(searchState.query, searchState.results, false);
}

function showHeader(view: Extract<View, { type: 'show' }>, loaded: Page): UiNode {
	const info = loaded.show;
	const saved = isShowSaved(view.href);
	const buttons: UiNode[] = [
		{
			type: 'button',
			label: saved ? s.saved : s.save,
			icon: saved ? 'check' : 'bookmark',
			variant: saved ? 'soft' : 'solid',
			size: 'lg',
			onSelect: 'toggleSave'
		},
		...(info?.trailerHref
			? [
					{
						type: 'button',
						label: s.trailer,
						icon: 'play',
						variant: 'soft',
						size: 'lg',
						action: { type: 'session', sessionId: info.trailerHref }
					} as UiNode
				]
			: [])
	];
	return {
		type: 'container',
		direction: 'row',
		alignStart: true,
		children: [
			...(loaded.image ? [{ type: 'image', src: loaded.image, aspect: 'video', width: '26rem' } as UiNode] : []),
			{
				type: 'container',
				direction: 'column',
				grow: true,
				children: [
					{ type: 'text', value: loaded.title || view.title, variant: 'display', lines: 2 },
					...(info?.publisher ? [{ type: 'text', value: info.publisher, variant: 'subtitle' } as UiNode] : []),
					...(loaded.description ? [{ type: 'text', value: loaded.description, variant: 'body', lines: 4 } as UiNode] : []),
					{ type: 'container', direction: 'row', children: buttons }
				]
			}
		]
	};
}

// Where a show's episodes come from: one season's widget (oldest first, so
// "next" is the next episode), or the whole show's.
function episodesSource(view: Extract<View, { type: 'show' }>, loaded: Page): { href: string; seasoned: boolean } | undefined {
	const info = loaded.show;
	if (!info?.episodesHref) return undefined;
	const season = seasons.get(view.href) ?? info.seasons[0];
	if (season && info.seasons.length > 0) return { href: seasonHref(info.episodesHref, season), seasoned: true };
	return { href: info.episodesHref, seasoned: false };
}

function showView(view: Extract<View, { type: 'show' }>): UiNode {
	const loaded = freshPage(view.href);
	if (!loaded) return pendingView(view.href);
	const info = loaded.show;
	const children: UiNode[] = [showHeader(view, loaded)];
	if (info && info.seasons.length > 1) {
		const current = seasons.get(view.href) ?? info.seasons[0];
		children.push({
			type: 'container',
			direction: 'row',
			wrap: true,
			children: info.seasons.map(
				(season): UiNode => ({
					type: 'button',
					label: s.season(season),
					variant: 'soft',
					selected: season === current,
					size: 'md',
					onSelect: `season:${season}`
				})
			)
		});
	}
	const source = episodesSource(view, loaded);
	if (source) {
		const title = info && info.seasons.length > 0 ? s.season(seasons.get(view.href) ?? info.seasons[0] ?? '1') : s.episodes;
		children.push(gridView(source.href, title, { hideAccessible: true, ...(source.seasoned ? { context: source.href } : {}) }));
	} else {
		children.push(...loaded.widgets.map((widget) => shelf(widget)));
	}
	return { type: 'container', direction: 'column', children };
}

function openedView(view: View): UiNode {
	const body =
		view.type === 'show'
			? showView(view)
			: view.type === 'grid'
				? gridView(view.href, view.title)
				: {
						type: 'container' as const,
						direction: 'column' as const,
						title: view.title,
						children: [pageView(view.href, false)]
					};
	return { type: 'container', direction: 'column', children: [backRow(), body] };
}

function sectionView(): UiNode {
	switch (section) {
		case 'live':
			return liveView();
		case 'channels':
			return channelsView();
		case 'saved':
			return savedView();
		case 'history':
			return historyView();
		case 'search':
			return searchView();
		default: {
			const href = BROWSE.find((entry) => entry.id === section)?.href ?? homeHref;
			return pageView(href, section === 'home');
		}
	}
}

function mainView(): UiNode {
	if (typing) return searchView();
	const top = stack[stack.length - 1];
	return top ? openedView(top) : sectionView();
}

function navButton(entry: Section): UiNode {
	return {
		type: 'button',
		label: entry.label(s),
		variant: 'nav',
		icon: entry.icon,
		selected: entry.id === section && !typing,
		onSelect: `nav:${entry.id}`
	};
}

function sidebar(): UiNode {
	return {
		type: 'container',
		direction: 'column',
		width: SIDEBAR_WIDTH,
		sticky: true,
		children: [
			{
				type: 'textInput',
				label: s.search,
				placeholder: s.searchPlaceholder,
				search: true,
				suggestions: keyboardSuggestions,
				onInput: 'typing',
				onSubmit: 'search'
			},
			...BROWSE.map(navButton),
			{ type: 'text', value: s.mine, variant: 'title' },
			...MINE.map(navButton)
		]
	};
}

function publishScreen() {
	app.publishScreen({
		screenId: SCREEN_ID,
		root: {
			type: 'container',
			direction: 'row',
			alignStart: true,
			children: [sidebar(), { type: 'container', direction: 'column', grow: true, children: [mainView()] }]
		}
	});
}

// --- dashboard -------------------------------------------------------------------

function historyCard(entry: SavedEntry): HomeCard {
	return {
		kind: 'suggestion',
		id: `history:${entry.href}`,
		title: entry.title,
		meta: entry.subtitle ?? s.recentlyWatched,
		image: entry.image ?? '',
		action: { type: 'session', sessionId: entry.href }
	};
}

function teaserHomeCard(teaser: Teaser): HomeCard {
	return {
		kind: 'suggestion',
		id: teaser.id,
		title: teaser.title,
		meta: showOf(teaser) ?? teaser.publisher ?? 'ARD',
		image: teaser.image ?? '',
		action: { type: 'session', sessionId: teaser.href }
	};
}

// Lately watched videos first, then the mediathek's own picks: playable ones
// only, since a home card can't open a show inside the app.
function dashboardCards(): HomeCard[] {
	const cards = history()
		.filter((entry) => !entry.live)
		.slice(0, DASHBOARD_HISTORY)
		.map(historyCard);
	const seen = new Set(cards.map((card) => card.action.type === 'session' && card.action.sessionId));
	for (const widget of freshPage(homeHref)?.widgets ?? []) {
		for (const teaser of widget.teasers) {
			if (cards.length >= DASHBOARD_CARDS) return cards;
			if (teaser.kind !== 'play' || teaser.startsAt || !teaser.image || seen.has(teaser.href)) continue;
			seen.add(teaser.href);
			cards.push(teaserHomeCard(teaser));
		}
	}
	return cards;
}

function publishDashboard() {
	app.publishDashboard({ cards: dashboardCards() });
}

// --- loading -----------------------------------------------------------------------

async function loadPage(href: string, force = false): Promise<void> {
	const cached = pages.get(href);
	if (!force && cached && Date.now() - cached.at < PAGE_TTL_MS) return;
	if (loading.has(href)) return;
	loading.add(href);
	failed.delete(href);
	try {
		pages.set(href, { value: await page(href), at: Date.now() });
	} catch (err) {
		// A stale copy stays on screen; only a page never loaded shows the error.
		if (!pages.has(href)) failed.add(href);
		log('error', `page ${href} failed: ${errorText(err)}`);
	} finally {
		loading.delete(href);
	}
	if (href === homeHref) publishDashboard();
	publishScreen();
}

async function loadGrid(href: string): Promise<void> {
	const key = `grid:${href}`;
	const grid = grids.get(href) ?? { teasers: [], total: 0, nextPage: 0, done: false };
	if (grid.done || loading.has(key)) return;
	loading.add(key);
	failed.delete(key);
	try {
		const next = await widgetPage(href, grid.nextPage);
		const seen = new Set(grid.teasers.map((teaser) => teaser.href));
		const fresh = next.teasers.filter((teaser) => !seen.has(teaser.href));
		const teasers = [...grid.teasers, ...fresh];
		grids.set(href, {
			teasers,
			total: next.total,
			nextPage: grid.nextPage + 1,
			done: fresh.length === 0 || teasers.length >= next.total
		});
	} catch (err) {
		failed.add(key);
		log('error', `grid ${href} page ${grid.nextPage} failed: ${errorText(err)}`);
	} finally {
		loading.delete(key);
	}
	publishScreen();
}

// Whatever the current view needs that isn't loaded yet.
function loadCurrent(force = false): Promise<void> {
	if (typing) return Promise.resolve();
	const top = stack[stack.length - 1];
	if (top?.type === 'grid') return grids.has(top.href) && !force ? Promise.resolve() : loadGrid(top.href);
	if (top) return loadShowOrPage(top, force);
	if (section === 'live') return loadPage(homeHref, force);
	if (section === 'search') return searchState && !searchState.results ? runSearch(searchState.query) : Promise.resolve();
	const href = BROWSE.find((entry) => entry.id === section)?.href;
	return href ? loadPage(href, force) : Promise.resolve();
}

async function loadShowOrPage(view: View, force: boolean): Promise<void> {
	await loadPage(view.href, force);
	if (view.type !== 'show') return;
	const loaded = freshPage(view.href);
	const source = loaded && episodesSource(view, loaded);
	if (source && (force || !grids.has(source.href))) {
		if (force) grids.delete(source.href);
		await loadGrid(source.href);
	}
}

// --- search ------------------------------------------------------------------------

let typingTimer: ReturnType<typeof setTimeout> | undefined;
let suggestionQuery = '';

function textOf(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

async function runSearch(query: string): Promise<void> {
	clearTimeout(typingTimer);
	typing = undefined;
	keyboardSuggestions = [];
	suggestionQuery = '';
	rememberSearch(query);
	section = 'search';
	stack = [];
	failed.delete('search');
	grids.delete(searchVideosHref(query));
	const current: NonNullable<typeof searchState> = { query };
	searchState = current;
	publishScreen();
	try {
		current.results = await search(query);
		// The first page of videos seeds the grid that pages on from there.
		grids.set(searchVideosHref(query), {
			teasers: current.results.videos,
			total: current.results.videoTotal,
			nextPage: 1,
			done: current.results.videos.length >= current.results.videoTotal || current.results.videos.length === 0
		});
	} catch (err) {
		if (searchState === current) failed.add('search');
		log('error', `search "${query}" failed: ${errorText(err)}`);
	}
	if (searchState === current) publishScreen();
}

function onTyping(value: unknown) {
	const text = textOf(value);
	const current: NonNullable<typeof typing> = { text };
	typing = current;
	clearTimeout(typingTimer);
	// Results follow the typing after a short pause, so each keystroke
	// doesn't start its own search.
	if (text.length >= 2) {
		typingTimer = setTimeout(async () => {
			try {
				const results = await search(text);
				if (typing === current) current.results = results;
			} catch (err) {
				log('warn', `live results for "${text}" failed: ${errorText(err)}`);
				if (typing === current) current.results = { shows: [], showTotal: 0, videos: [], videoTotal: 0 };
			}
			if (typing === current) publishScreen();
		}, 400);
	}
	publishScreen();
	void suggest(text);
}

async function suggest(text: string) {
	suggestionQuery = text;
	let next: string[] = [];
	if (text.length >= 2) {
		try {
			next = await suggestions(text);
		} catch (err) {
			log('warn', `suggestions for "${text}" failed: ${errorText(err)}`);
		}
	}
	// A slower answer for text that has since changed would flash old entries.
	if (suggestionQuery !== text) return;
	keyboardSuggestions = next;
	publishScreen();
}

// --- events ------------------------------------------------------------------------

function leaveTyping() {
	clearTimeout(typingTimer);
	typing = undefined;
	keyboardSuggestions = [];
}

function onNav(id: string) {
	const target = [...BROWSE, ...MINE].find((entry) => entry.id === id)?.id ?? (id === 'search' ? 'search' : undefined);
	if (!target) return;
	leaveTyping();
	section = target;
	stack = [];
	publishScreen();
	void loadCurrent();
}

function open(view: View) {
	leaveTyping();
	stack = [...stack, view];
	publishScreen();
	void loadCurrent();
}

function onOpen(id: string) {
	const teaser = teaserById.get(Number(id));
	if (!teaser) return;
	open({ type: teaser.kind === 'show' ? 'show' : 'page', href: teaser.href, title: teaser.title });
}

function onGrid(id: string) {
	const widget = widgetById.get(Number(id));
	if (widget) open({ type: 'grid', href: widget.href, title: widget.title });
}

function onMore(id: string) {
	const widget = widgetById.get(Number(id));
	if (widget) void loadGrid(widget.href);
}

function onBack() {
	leaveTyping();
	stack = stack.slice(0, -1);
	publishScreen();
	void loadCurrent();
}

function currentShow(): Extract<View, { type: 'show' }> | undefined {
	const top = stack[stack.length - 1];
	return top?.type === 'show' ? top : undefined;
}

function onSeason(season: string) {
	const view = currentShow();
	if (!view) return;
	seasons.set(view.href, season);
	publishScreen();
	void loadShowOrPage(view, false);
}

function onToggleSave() {
	const view = currentShow();
	const loaded = view && freshPage(view.href);
	if (!view || !loaded) return;
	toggleShow({
		href: view.href,
		title: loaded.title || view.title,
		...(loaded.show?.publisher ? { subtitle: loaded.show.publisher } : {}),
		...(loaded.image ? { image: loaded.image.replace(/w=\d+/, 'w=640') } : {})
	});
	publishScreen();
}

function onChannel(partner: string) {
	const channel = CHANNELS.find((entry) => entry.partner === partner);
	if (channel) open({ type: 'page', href: channelHref(channel.partner), title: channel.name });
}

function onRetry() {
	if (section === 'search' && searchState && !stack.length) return void runSearch(searchState.query);
	const top = stack[stack.length - 1];
	if (top?.type === 'grid') failed.delete(`grid:${top.href}`);
	void loadCurrent(true);
}

const EXACT_EVENTS = new Map<string, (value: unknown) => void>([
	['typing', onTyping],
	['search', (value) => {
		const query = textOf(value);
		if (query) void runSearch(query);
	}],
	['back', onBack],
	['retry', onRetry],
	['toggleSave', onToggleSave],
	['clearHistory', () => {
		clearHistory();
		publishScreen();
		publishDashboard();
	}]
]);

// Patterns are anchored so a malformed id is ignored like an unknown event.
const PATTERN_EVENTS: [RegExp, (match: string) => void][] = [
	[/^nav:([a-z]+)$/, onNav],
	[/^open:(\d+)$/, onOpen],
	[/^grid:(\d+)$/, onGrid],
	[/^more:(\d+)$/, onMore],
	[/^season:(\d+)$/, onSeason],
	[/^channel:([a-z0-9]+)$/, onChannel],
	[
		/^recent:(\d+)$/,
		(index) => {
			const query = recentSearches()[Number(index)];
			if (query) void runSearch(query);
		}
	]
];

function routeUiEvent(eventId: string, value: unknown) {
	const exact = EXACT_EVENTS.get(eventId);
	if (exact) return exact(value);
	for (const [pattern, handler] of PATTERN_EVENTS) {
		const match = pattern.exec(eventId);
		if (match) return handler(match[1] ?? '');
	}
}

// --- playback ----------------------------------------------------------------------

// What a history card says under the title: the show, else the broadcaster.
function historySubtitle(detail: { title: string; showTitle?: string; publisher?: string; live: boolean }): string | undefined {
	if (detail.live) return detail.publisher;
	const plain = (text: string) => text.toLocaleLowerCase('de').replace(/[^\p{L}\p{N}]+/gu, '');
	const show = detail.showTitle && !plain(detail.title).startsWith(plain(detail.showTitle)) ? detail.showTitle : undefined;
	return show ?? detail.publisher;
}

async function resolve(sessionId: string, maxHeight: number | undefined) {
	const detail = await item(sessionId);
	if (detail.startsAt) throw new Error(s.notStarted(when(detail.startsAt)));
	const subtitleTracks = detail.subtitles.map((track) => ({
		language: track.language,
		kind: 'caption' as const,
		url: track.url,
		format: 'vtt' as const
	}));
	const common = {
		vcodec: 'h264',
		title: detail.title,
		duration: detail.live ? 0 : (detail.durationSeconds ?? 0),
		...(detail.live ? { live: true } : {}),
		...(subtitleTracks.length > 0 ? { subtitleTracks } : {})
	};
	rememberPlayed({
		href: sessionId,
		title: detail.title,
		...(historySubtitle(detail) ? { subtitle: historySubtitle(detail) } : {}),
		...(detail.image ? { image: detail.image } : {}),
		...(detail.live ? { live: true } : {})
	});
	publishDashboard();
	if (detail.hls) {
		// The player picks variants itself; the heights are for its picker.
		// A master the CDN refuses falls back to the progressive files.
		let refused = false;
		const qualities = await variantHeights(detail.hls).catch((err: unknown) => {
			refused = err instanceof HttpError;
			log('warn', `HLS master of ${sessionId}: ${errorText(err)}`);
			return [];
		});
		if (!refused || detail.mp4.length === 0) {
			return {
				...common,
				videoUrl: detail.hls,
				videoContainer: 'hls' as const,
				...(qualities.length > 1 ? { qualities } : {})
			};
		}
	}
	const file = pickMp4(detail.mp4, maxHeight);
	if (!file) throw new Error(detail.geoBlocked ? s.geoBlocked : s.noStream);
	return { ...common, videoUrl: file.url, videoContainer: 'mp4' as const };
}

// The episode after this one in the season it was started from, or the
// first of the next season. The context is that season's widget URL (see
// showView), so the order is the show's own.
async function nextInSeason(sessionId: string, context: string): Promise<string | undefined> {
	for (let attempt = 0; attempt < 6; attempt++) {
		const grid = grids.get(context);
		const teasers = (grid?.teasers ?? []).filter((teaser) => !isAccessibleVersion(teaser));
		const index = teasers.findIndex((teaser) => teaser.href === sessionId);
		if (index >= 0 && index + 1 < teasers.length) {
			const next = teasers[index + 1];
			return next?.kind === 'play' ? next.href : undefined;
		}
		if (grid?.done) return index >= 0 ? firstOfNextSeason(context) : undefined;
		await loadGrid(context);
		if (failed.has(`grid:${context}`)) return undefined;
	}
	return undefined;
}

async function firstOfNextSeason(context: string): Promise<string | undefined> {
	const url = new URL(context);
	const season = url.searchParams.get('seasonNumber');
	if (url.searchParams.get('seasoned') !== 'true' || !season || !/^\d+$/.test(season)) return undefined;
	const next = seasonHref(context, String(Number(season) + 1));
	if (!grids.has(next)) await loadGrid(next);
	return grids.get(next)?.teasers.find((teaser) => teaser.kind === 'play' && !isAccessibleVersion(teaser))?.href;
}

// --- protocol ------------------------------------------------------------------------

let activated = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

// The mediathek may be unreachable when the app starts (the TV just booted,
// Wi-Fi still joining), so a failed first load is tried again on its own.
async function activate() {
	await loadPage(homeHref, true);
	if (!pages.has(homeHref)) {
		clearTimeout(retryTimer);
		retryTimer = setTimeout(() => void activate(), ACTIVATE_RETRY_MS);
	}
}

const app = defineApp(() => ({
	async onActivate() {
		s = stringsFor(app.locale);
		await loadLibrary();
		activated = true;
		publishScreen();
		publishDashboard();
		await activate();
	},

	// The app's own words switch language; the content is German either way.
	onLocale() {
		s = stringsFor(app.locale);
		if (!activated) return;
		publishScreen();
		publishDashboard();
	},

	// The home page goes stale through the day; loadPage keeps it a while.
	onRefreshDashboard() {
		if (activated) void loadPage(homeHref);
	},

	onUiEvent(event) {
		if (activated && event.screenId === SCREEN_ID) routeUiEvent(event.eventId, event.value);
	},

	// The session id is the item page URL the card was built from, so the
	// stream is resolved from live data.
	resolveStream: ({ sessionId, maxHeight }) => resolve(sessionId, maxHeight),

	resolveNext: async ({ sessionId, context }) => {
		if (!context) return {};
		try {
			// Well inside the host's request timeout.
			const next = await Promise.race([
				nextInSeason(sessionId, context),
				new Promise<undefined>((done) => setTimeout(() => done(undefined), 10_000).unref())
			]);
			return next ? { sessionId: next } : {};
		} catch (err) {
			log('warn', `next episode failed: ${errorText(err)}`);
			return {};
		}
	}
}));
