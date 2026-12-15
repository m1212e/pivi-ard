// What the app remembers per profile, in pivi's /storage volume (permission
// `storage`): the videos played lately, the shows the viewer saved, and recent
// searches. The ARD Mediathek has no account to keep these in, so they live on
// the box. Without storage (the permission switched off) everything still works
// for the session and is simply forgotten on restart.
import { hasStorage, readJson, storagePath, writeJson } from '@pivi/sdk/storage';

export type SavedEntry = {
	href: string;
	title: string;
	subtitle?: string;
	image?: string;
	live?: boolean;
	// When it was played or saved, ms since the epoch.
	at: number;
};

type Library = {
	history: SavedEntry[];
	shows: SavedEntry[];
	searches: string[];
};

const FILE = 'library.json';
export const HISTORY_LIMIT = 60;
const SHOWS_LIMIT = 200;
const SEARCHES_LIMIT = 8;

let library: Library = { history: [], shows: [], searches: [] };
let writing: Promise<void> = Promise.resolve();

function entries(value: unknown): SavedEntry[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(entry): entry is SavedEntry =>
			!!entry && typeof entry.href === 'string' && typeof entry.title === 'string' && typeof entry.at === 'number'
	);
}

export async function loadLibrary(): Promise<void> {
	if (!hasStorage()) return;
	try {
		const stored = await readJson<Partial<Library>>(storagePath(FILE));
		library = {
			history: entries(stored?.history).slice(0, HISTORY_LIMIT),
			shows: entries(stored?.shows).slice(0, SHOWS_LIMIT),
			searches: Array.isArray(stored?.searches)
				? stored.searches.filter((query): query is string => typeof query === 'string').slice(0, SEARCHES_LIMIT)
				: []
		};
	} catch (err) {
		console.error(`[warn] library unreadable, starting empty: ${String(err)}`);
	}
}

// Writes are chained so two quick changes can't land out of order.
function save() {
	if (!hasStorage()) return;
	const snapshot = structuredClone(library);
	writing = writing
		.then(() => writeJson(storagePath(FILE), snapshot))
		.catch((err: unknown) => console.error(`[warn] library not saved: ${String(err)}`));
}

function upsert(list: SavedEntry[], entry: SavedEntry, limit: number): SavedEntry[] {
	return [entry, ...list.filter((other) => other.href !== entry.href)].slice(0, limit);
}

export function history(): readonly SavedEntry[] {
	return library.history;
}

export function rememberPlayed(entry: Omit<SavedEntry, 'at'>) {
	library.history = upsert(library.history, { ...entry, at: Date.now() }, HISTORY_LIMIT);
	save();
}

export function clearHistory() {
	library.history = [];
	save();
}

export function savedShows(): readonly SavedEntry[] {
	return library.shows;
}

export function isShowSaved(href: string): boolean {
	return library.shows.some((show) => show.href === href);
}

/** Saves the show, or forgets it when it was saved. Answers whether it is saved now. */
export function toggleShow(entry: Omit<SavedEntry, 'at'>): boolean {
	if (isShowSaved(entry.href)) {
		library.shows = library.shows.filter((show) => show.href !== entry.href);
		save();
		return false;
	}
	library.shows = upsert(library.shows, { ...entry, at: Date.now() }, SHOWS_LIMIT);
	save();
	return true;
}

export function recentSearches(): readonly string[] {
	return library.searches;
}

export function rememberSearch(query: string) {
	const key = query.toLocaleLowerCase('de');
	library.searches = [query, ...library.searches.filter((other) => other.toLocaleLowerCase('de') !== key)].slice(
		0,
		SEARCHES_LIMIT
	);
	save();
}

/** For tests: start from a clean slate. */
export function resetLibrary() {
	library = { history: [], shows: [], searches: [] };
}
