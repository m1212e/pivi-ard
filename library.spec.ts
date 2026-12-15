import { describe, expect, it, beforeEach } from 'vitest';
import { HISTORY_LIMIT, history, isShowSaved, recentSearches, rememberPlayed, rememberSearch, resetLibrary, toggleShow } from './library';

describe('library', () => {
	beforeEach(() => resetLibrary());

	it('keeps the latest play first, once', () => {
		rememberPlayed({ href: 'a', title: 'A' });
		rememberPlayed({ href: 'b', title: 'B' });
		rememberPlayed({ href: 'a', title: 'A' });
		expect(history().map((entry) => entry.href)).toEqual(['a', 'b']);
	});

	it('caps the history', () => {
		for (let i = 0; i < HISTORY_LIMIT + 10; i++) rememberPlayed({ href: `v${i}`, title: `V${i}` });
		expect(history()).toHaveLength(HISTORY_LIMIT);
	});

	it('saves and forgets a show', () => {
		expect(toggleShow({ href: 's', title: 'S' })).toBe(true);
		expect(isShowSaved('s')).toBe(true);
		expect(toggleShow({ href: 's', title: 'S' })).toBe(false);
		expect(isShowSaved('s')).toBe(false);
	});

	it('remembers searches without case duplicates', () => {
		rememberSearch('Tatort');
		rememberSearch('tagesschau');
		rememberSearch('tatort');
		expect(recentSearches()).toEqual(['tatort', 'tagesschau']);
	});
});
