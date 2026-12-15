// The signed-in account's own lists, kept in ARD's Firestore database
// (project ardmt-prod) where the ARD Mediathek's web, phone and TV apps keep
// them: mediathek/{uid}/lists/{list}/items, one document per entry, its id
// the clip's or show's id.
//
// - playhistory: what was watched where, with the position (playtime, seconds)
//   and whether it was finished: the mediathek's "Weiterschauen".
// - watchlist: videos on the account's Merkliste.
// - groupings: the shows the account follows ("Meine Sendungen").
//
// The shapes were read from a real account in December 2026.
import { idToken, SignedOutError, userId } from './auth';

const FIRESTORE = 'https://firestore.googleapis.com/v1/projects/ardmt-prod/databases/(default)/documents';
const PAGE_SIZE = 300;

export type ListName = 'playhistory' | 'watchlist' | 'groupings';

export type Entry = {
	id: string;
	type: string;
	updatedOn?: string;
	playtime?: number;
	completed?: boolean;
};

type FirestoreValue = {
	stringValue?: string;
	integerValue?: string;
	doubleValue?: number;
	booleanValue?: boolean;
	timestampValue?: string;
};

type FirestoreDocument = { name?: string; fields?: Record<string, FirestoreValue> };

/** One Firestore document as an entry, or nothing for one without an id. */
export function parseEntry(doc: FirestoreDocument): Entry | undefined {
	const fields = doc.fields ?? {};
	const id = fields.id?.stringValue ?? doc.name?.split('/').pop();
	if (!id) return undefined;
	const playtime = fields.playtime?.integerValue ?? fields.playtime?.doubleValue;
	return {
		id,
		type: fields.type?.stringValue ?? '',
		...(fields.updatedOn?.timestampValue ? { updatedOn: fields.updatedOn.timestampValue } : {}),
		...(playtime !== undefined ? { playtime: Number(playtime) } : {}),
		...(fields.completed?.booleanValue !== undefined ? { completed: fields.completed.booleanValue } : {})
	};
}

/** Newest first, the way the mediathek lists them. */
export function newestFirst(entries: Entry[]): Entry[] {
	return [...entries].sort((a, b) => (b.updatedOn ?? '').localeCompare(a.updatedOn ?? ''));
}

async function request(method: string, path: string, body?: unknown, retried = false): Promise<unknown> {
	const uid = userId();
	if (!uid) throw new SignedOutError('Not signed in');
	const token = await idToken(retried);
	const response = await fetch(`${FIRESTORE}/mediathek/${encodeURIComponent(uid)}/${path}`, {
		method,
		headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
		...(body ? { body: JSON.stringify(body) } : {}),
		signal: AbortSignal.timeout(15_000)
	});
	// A token the clock or a revocation made stale: refresh once and retry.
	if (response.status === 401 && !retried) return request(method, path, body, true);
	if (!response.ok) throw new Error(`ARD account answered ${response.status}`);
	return response.status === 204 ? undefined : response.json().catch(() => undefined);
}

export async function list(name: ListName): Promise<Entry[]> {
	const entries: Entry[] = [];
	let pageToken = '';
	for (let page = 0; page < 10; page++) {
		const query = `pageSize=${PAGE_SIZE}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
		const data = (await request('GET', `lists/${name}/items?${query}`)) as
			| { documents?: FirestoreDocument[]; nextPageToken?: string }
			| undefined;
		for (const doc of data?.documents ?? []) {
			const entry = parseEntry(doc);
			if (entry) entries.push(entry);
		}
		pageToken = data?.nextPageToken ?? '';
		if (!pageToken) break;
	}
	return newestFirst(entries);
}

function itemPath(name: ListName, id: string): string {
	return `lists/${name}/items/${encodeURIComponent(id)}`;
}

/** Adds an entry the way the mediathek's apps write it. */
export async function add(name: ListName, id: string, type: string): Promise<void> {
	await request('PATCH', itemPath(name, id), {
		fields: {
			id: { stringValue: id },
			type: { stringValue: type },
			updatedOn: { timestampValue: new Date().toISOString() }
		}
	});
}

/** One entry, or undefined when the list doesn't have it. */
export async function get(name: ListName, id: string): Promise<Entry | undefined> {
	try {
		const doc = (await request('GET', itemPath(name, id))) as FirestoreDocument | undefined;
		return doc ? parseEntry(doc) : undefined;
	} catch (err) {
		if (err instanceof Error && err.message.endsWith(' 404')) return undefined;
		throw err;
	}
}

/**
 * Where a video was left, written to the play history the way the
 * mediathek's players keep it, so "Weiterschauen" on every device has it.
 */
export async function savePlaytime(id: string, seconds: number, completed: boolean): Promise<void> {
	await request('PATCH', itemPath('playhistory', id), {
		fields: {
			id: { stringValue: id },
			type: { stringValue: 'vod' },
			playtime: { integerValue: String(Math.max(0, Math.round(seconds))) },
			completed: { booleanValue: completed },
			updatedOn: { timestampValue: new Date().toISOString() }
		}
	});
}

export async function remove(name: ListName, id: string): Promise<void> {
	await request('DELETE', itemPath(name, id));
}
