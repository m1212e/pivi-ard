import { describe, expect, it } from 'vitest';
import { newestFirst, parseEntry } from './account';
import { claimsOf, sessionFrom } from './auth';

describe('account entries', () => {
	it('reads a play history document', () => {
		const entry = parseEntry({
			name: 'projects/ardmt-prod/databases/(default)/documents/mediathek/u/lists/playhistory/items/abc',
			fields: {
				id: { stringValue: 'abc' },
				type: { stringValue: 'vod' },
				playtime: { integerValue: '1574' },
				completed: { booleanValue: false },
				updatedOn: { timestampValue: '2026-05-06T18:54:19.343824Z' }
			}
		});
		expect(entry).toEqual({ id: 'abc', type: 'vod', playtime: 1574, completed: false, updatedOn: '2026-05-06T18:54:19.343824Z' });
	});

	it('falls back to the document name for the id', () => {
		expect(parseEntry({ name: '.../items/xyz', fields: { type: { stringValue: 'grouping' } } })?.id).toBe('xyz');
		expect(parseEntry({})).toBeUndefined();
	});

	it('sorts newest first', () => {
		const sorted = newestFirst([
			{ id: 'old', type: 'vod', updatedOn: '2025-01-01T00:00:00Z' },
			{ id: 'new', type: 'vod', updatedOn: '2026-01-01T00:00:00Z' }
		]);
		expect(sorted.map((entry) => entry.id)).toEqual(['new', 'old']);
	});
});

describe('session', () => {
	const payload = Buffer.from(JSON.stringify({ user_id: 'u1', name: 'Felix', email: 'f@example.com', exp: 2_000_000_000 })).toString('base64url');
	const token = `x.${payload}.y`;

	it('reads the account from the ID token', () => {
		expect(claimsOf(token).user_id).toBe('u1');
		expect(sessionFrom(token, 'r', 'https://securetoken.googleapis.com/v1/token?key=k')).toMatchObject({
			userId: 'u1',
			name: 'Felix',
			expiresAt: 2_000_000_000_000,
			refreshUrl: 'https://securetoken.googleapis.com/v1/token?key=k'
		});
	});

	it("ignores a refresh URL that is not Google's token service", () => {
		expect(sessionFrom(token, 'r', 'https://evil.example/token').refreshUrl).toBeUndefined();
	});
});
