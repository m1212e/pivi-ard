// Entry point of the ARD Mediathek app: speaks the host protocol over
// stdin/stdout (see @pivi/sdk/protocol.ts). The home page's editorial shelves,
// the editorials and search come from ARD's page-gateway API (api.ts); a
// playable card starts playback through the shared player, with the teaser's
// item page URL doubling as the session id — an opaque string to the host.
import type { HomeCard } from '@pivi/sdk/dashboard';
import type { HostIcon } from '@pivi/sdk/icons';
import type { UiNode } from '@pivi/sdk/ui';
import { defineApp } from '@pivi/sdk/app';
import { compilation, editorial, home, item, search, variantHeights, type Teaser } from './api';

const SCREEN_ID = 'browse';
const SIDEBAR_WIDTH = '14rem';
const DASHBOARD_CARDS = 15;
const EMPTY_ERROR = "Couldn't load this right now.";

// The editorials the mediathek itself links on its front page.
const CATEGORIES: { id: string; label: string; icon: HostIcon }[] = [
	{ id: 'filme', label: 'Filme', icon: 'grid' },
	{ id: 'serien', label: 'Serien', icon: 'grid' },
	{ id: 'dokus', label: 'Dokus', icon: 'grid' },
	{ id: 'tagesschau', label: 'Tagesschau', icon: 'home' },
	{ id: 'sport', label: 'Sport', icon: 'grid' },
	{ id: 'kinderfamilie', label: 'Kinder', icon: 'grid' }
];

function log(level: 'warn' | 'error', message: string) {
	console.error(`[${level}] ${message}`);
}

// --- state ---------------------------------------------------------------

let section = 'home';
let homeShelves: { title: string; teasers: Teaser[] }[] | undefined;
// The teasers of the open category, by its id, kept so switching back is fast.
const categoryCache = new Map<string, Teaser[]>();
// A series or compilation opened from a card, with its own teasers.
let openCollection: { href: string; title: string; teasers?: Teaser[] } | undefined;
let searchState: { query: string; results?: Teaser[] } | undefined;
// Keys that last failed to load: a section id, `search` or `collection:<href>`.
const failed = new Set<string>();

// --- rendering -----------------------------------------------------------

// The sessionId is the teaser's item page URL: exactly what resolveStream
// needs, and opaque to the host.
function sessionId(teaser: Teaser): string {
	return teaser.href;
}

function teaserCard(teaser: Teaser): UiNode {
	const badge = teaser.live ? 'Live' : undefined;
	const node: UiNode = {
		type: 'mediaCard',
		title: teaser.title,
		meta: teaser.publisher ?? '',
		image: teaser.image ?? '',
		...(badge ? { badge } : {})
	};
	if (teaser.playable) {
		return { ...node, action: { type: 'session', sessionId: sessionId(teaser) } };
	}
	return { ...node, onSelect: `open:${encodeURIComponent(teaser.href)}:${encodeURIComponent(teaser.title)}` };
}

function grid(cards: UiNode[], title?: string): UiNode {
	return { type: 'container', direction: 'row', wrap: true, title, children: cards };
}

function statusMessage(text: string, retry?: string): UiNode {
	return {
		type: 'container',
		direction: 'column',
		center: true,
		children: [
			{ type: 'text', value: text, variant: 'headline' },
			...(retry
				? [{ type: 'button', label: 'Try again', size: 'lg', onSelect: retry } as UiNode]
				: [])
		]
	};
}

function pending(key: string, retry: string): UiNode {
	return failed.has(key) ? statusMessage(EMPTY_ERROR, retry) : { type: 'spinner' };
}

function homeView(): UiNode {
	if (!homeShelves) return pending('home', 'nav:home');
	const shelves = homeShelves
		.map((shelf) => ({
			type: 'shelf',
			title: shelf.title,
			children: shelf.teasers.map(teaserCard)
		}) satisfies UiNode)
		.filter((shelf) => shelf.children.length > 0);
	return shelves.length === 0 ? statusMessage('Nothing to browse right now.') : { type: 'container', direction: 'column', children: shelves };
}

function categoryView(): UiNode {
	if (section === 'home') return homeView();
	const teasers = categoryCache.get(section);
	if (!teasers) return pending(section, `nav:${section}`);
	if (teasers.length === 0) return statusMessage('Nothing in here right now.');
	return grid(teasers.map(teaserCard));
}

function collectionView(open: NonNullable<typeof openCollection>): UiNode {
	const teasers = open.teasers;
	const body = !teasers
		? pending(`collection:${open.href}`, `open:${encodeURIComponent(open.href)}:${encodeURIComponent(open.title)}`)
		: teasers.length === 0
			? statusMessage('Nothing in here yet.')
			: grid(teasers.map(teaserCard), open.title);
	return {
		type: 'container',
		direction: 'column',
		children: [
			{
				type: 'container',
				direction: 'row',
				children: [
					{ type: 'button', label: 'Back', icon: 'arrow-left', variant: 'soft', size: 'md', onSelect: 'back' }
				]
			},
			body
		]
	};
}

function searchView(): UiNode {
	if (!searchState) return statusMessage('Type something to search.');
	const { query, results } = searchState;
	if (!results) return pending('search', 'retrySearch');
	if (results.length === 0) return statusMessage(`No results for "${query}".`);
	return grid(results.map(teaserCard), `Results for "${query}"`);
}

function mainView(): UiNode {
	if (openCollection) return collectionView(openCollection);
	if (section === 'search') return searchView();
	return categoryView();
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
				label: 'Search',
				placeholder: 'Search the mediathek',
				search: true,
				onInput: 'typing',
				onSubmit: 'search'
			},
			{ type: 'button', label: 'Home', variant: 'nav', icon: 'home', selected: section === 'home' && !openCollection, onSelect: 'nav:home' },
			...CATEGORIES.map((category): UiNode => ({
				type: 'button',
				label: category.label,
				variant: 'nav',
				icon: category.icon,
				selected: section === category.id && !openCollection,
				onSelect: `nav:${category.id}`
			}))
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

function teaserToCard(teaser: Teaser): HomeCard {
	return {
		kind: 'suggestion',
		id: teaser.id,
		title: teaser.title,
		meta: teaser.publisher ?? 'ARD',
		image: teaser.image ?? '',
		...(teaser.playable ? { action: { type: 'session', sessionId: sessionId(teaser) } } : { action: { type: 'screen', screenId: SCREEN_ID } })
	};
}

function publishDashboard() {
	const teasers = homeShelves?.flatMap((shelf) => shelf.teasers) ?? [];
	app.publishDashboard({ cards: teasers.slice(0, DASHBOARD_CARDS).map(teaserToCard) });
}

// --- loading -------------------------------------------------------------

async function load(key: string, run: () => Promise<void>) {
	failed.delete(key);
	try {
		await run();
	} catch (err) {
		failed.add(key);
		log('error', `${key} failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	publishScreen();
}

function loadHome() {
	return load('home', async () => {
		homeShelves = (await home()).shelves;
		publishDashboard();
	});
}

function loadCategory(id: string) {
	if (id === 'home') return loadHome();
	if (categoryCache.has(id)) return Promise.resolve();
	return load(id, async () => {
		categoryCache.set(id, await editorial(id));
	});
}

async function loadDashboard() {
	if (!homeShelves) await loadHome();
	else publishDashboard();
}

// --- events --------------------------------------------------------------

let typingTimer: ReturnType<typeof setTimeout> | undefined;

function textOf(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

async function runSearch(query: string) {
	const current: NonNullable<typeof searchState> = { query };
	searchState = current;
	section = 'search';
	openCollection = undefined;
	failed.delete('search');
	publishScreen();
	try {
		current.results = await search(query);
	} catch (err) {
		if (searchState === current) failed.add('search');
		log('error', `search "${query}" failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (searchState === current) publishScreen();
}

function onTyping(value: unknown) {
	const text = textOf(value);
	clearTimeout(typingTimer);
	// Results follow the typing after a short pause, so each keystroke
	// doesn't start its own search.
	if (text.length >= 2) typingTimer = setTimeout(() => void runSearch(text), 400);
}

function onSearch(value: unknown) {
	clearTimeout(typingTimer);
	const text = textOf(value);
	if (text) void runSearch(text);
}

function onNav(target: string) {
	section = target;
	openCollection = undefined;
	if (target !== 'search') searchState = undefined;
	publishScreen();
	void loadCategory(target);
}

async function onOpen(href: string, title: string) {
	const current: NonNullable<typeof openCollection> = { href, title };
	openCollection = current;
	failed.delete(`collection:${href}`);
	publishScreen();
	try {
		current.teasers = await compilation(href);
	} catch (err) {
		if (openCollection === current) failed.add(`collection:${href}`);
		log('error', `collection ${title} failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (openCollection === current) publishScreen();
}

function routeUiEvent(eventId: string, value: unknown) {
	if (eventId === 'typing') return onTyping(value);
	if (eventId === 'search') return onSearch(value);
	if (eventId === 'retrySearch') return searchState && void runSearch(searchState.query);
	if (eventId === 'back') {
		openCollection = undefined;
		publishScreen();
		return;
	}
	const nav = /^nav:(.+)$/.exec(eventId);
	if (nav) return onNav(nav[1]);
	const open = /^open:([^:]+):(.*)$/.exec(eventId);
	if (open) void onOpen(decodeURIComponent(open[1]), decodeURIComponent(open[2]));
}

// --- protocol ------------------------------------------------------------

let activated = false;

const app = defineApp(() => ({
	onActivate() {
		activated = true;
		return loadHome();
	},

	// Everything on screen is German content with German titles; the next
	// publish would pick a locale up anyway, so this just repaints.
	onLocale() {
		if (activated) publishScreen();
	},

	// The home page goes stale within a day, reload it on refresh.
	onRefreshDashboard() {
		if (activated) void loadDashboard();
	},

	onUiEvent(event) {
		if (event.screenId === SCREEN_ID) routeUiEvent(event.eventId, event.value);
	},

	// The sessionId is the item page URL the card was built from (see
	// sessionId above), so the stream is resolved from live data.
	resolveStream: async ({ sessionId }) => {
		const detail = await item(sessionId);
		const stream = detail.streams[0];
		if (!stream) throw new Error('This video has no stream for the TV.');
		const qualities = await variantHeights(stream.url).catch(() => []);
		return {
			videoUrl: stream.url,
			vcodec: 'h264',
			videoContainer: 'hls',
			title: detail.title,
			duration: detail.live ? 0 : (detail.durationSeconds ?? 0),
			...(detail.live ? { live: true, controls: { seek: false, seekButtons: false } } : {}),
			...(qualities.length > 1 ? { qualities } : {}),
			...(detail.subtitles.length > 0
				? { subtitleTracks: detail.subtitles.map((track) => ({ language: track.language, kind: 'caption' as const, url: track.url, format: 'vtt' as const })) }
				: {})
		};
	}
}));
