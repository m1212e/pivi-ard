// The optional ARD account. ARD's TV apps sign in with a device code: the
// viewer confirms a short code on accounts.ard.de on their phone, and the box
// gets a Firebase session (project ardmt-prod, the one the ARD Mediathek web
// and TV apps share). The ID token reads the account's own lists in Firestore
// (account.ts); the refresh token keeps the session alive across restarts.
//
// Only the tokens are stored (storage permission, /storage/auth.json, mode
// 0600). Without storage the session lasts until the app restarts.
import { hasStorage, readJson, removeFile, storagePath, writeJson } from '@pivi/sdk/storage';

const ACCOUNTS = 'https://accounts.ard.de';
// "mt" is the ARD Mediathek's client id at accounts.ard.de.
const CLIENT_ID = 'mt';
const SECURE_TOKEN = 'https://securetoken.googleapis.com/v1/token';
// Where the session is refreshed. The device login hands out this URL with
// the public Firebase API key of the ARD Mediathek (project ardmt-prod) in
// it; this is the same one, for a session stored without it. The key only
// names the project, it grants nothing by itself.
const DEFAULT_REFRESH_URL = `${SECURE_TOKEN}?key=AIzaSyCF2YOOMBFsvcJ764b3n2wDAf8cVZQlmgE`;
const FILE = 'auth.json';
// Refresh this long before the ID token runs out.
const REFRESH_MARGIN_MS = 5 * 60_000;
// Refresh replies that mean the session is gone for good. Google answers
// passing trouble (QUOTA_EXCEEDED) with 400 too, so the code decides.
const REJECTED = ['TOKEN_EXPIRED', 'INVALID_REFRESH_TOKEN', 'USER_DISABLED', 'USER_NOT_FOUND', 'INVALID_ID_TOKEN'];

export class SignedOutError extends Error {}

export type Session = {
	idToken: string;
	refreshToken: string;
	userId: string;
	name: string;
	email: string;
	// ms since the epoch
	expiresAt: number;
	refreshUrl?: string;
};

export type DeviceCode = {
	userCode: string;
	verificationUrl: string;
	tokenUrl: string;
	expiresAt: number;
	intervalMs: number;
};

let session: Session | undefined;
let refreshing: Promise<Session> | undefined;

/** The claims of a JWT, unverified: Firestore checks the signature, this only reads the account's name. */
export function claimsOf(token: string): Record<string, unknown> {
	const payload = token.split('.')[1];
	if (!payload) throw new Error('Not a JWT');
	return JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<
		string,
		unknown
	>;
}

export function sessionFrom(idToken: string, refreshToken: string, refreshUrl?: string): Session {
	const claims = claimsOf(idToken);
	const userId = String(claims.user_id ?? claims.sub ?? '');
	if (!userId) throw new Error('ARD returned a token without a user');
	return {
		idToken,
		refreshToken,
		userId,
		name: typeof claims.name === 'string' ? claims.name : '',
		email: typeof claims.email === 'string' ? claims.email : '',
		expiresAt: typeof claims.exp === 'number' ? claims.exp * 1000 : Date.now() + 50 * 60_000,
		...(refreshUrl?.startsWith(`${SECURE_TOKEN}?`) ? { refreshUrl } : {})
	};
}

function isSession(value: unknown): value is Session {
	const candidate = value as Partial<Session> | undefined;
	return !!candidate && typeof candidate.refreshToken === 'string' && typeof candidate.idToken === 'string' && typeof candidate.userId === 'string';
}

async function persist() {
	if (!hasStorage()) return;
	if (session) await writeJson(storagePath(FILE), session);
	else await removeFile(storagePath(FILE)).catch(() => {});
}

export async function loadSession(): Promise<void> {
	if (!hasStorage()) return;
	try {
		const stored = await readJson(storagePath(FILE));
		if (isSession(stored)) session = stored;
	} catch (err) {
		console.error(`[warn] stored ARD session unreadable: ${String(err)}`);
	}
}

export function isSignedIn(): boolean {
	return !!session;
}

export function accountName(): string | undefined {
	return session ? session.name || session.email || undefined : undefined;
}

export function userId(): string | undefined {
	return session?.userId;
}

export async function signOut(): Promise<void> {
	session = undefined;
	refreshing = undefined;
	await persist();
}

async function refresh(current: Session): Promise<Session> {
	const response = await fetch(current.refreshUrl ?? DEFAULT_REFRESH_URL, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: current.refreshToken }),
		signal: AbortSignal.timeout(15_000)
	});
	const data = (await response.json().catch(() => undefined)) as
		| { id_token?: string; refresh_token?: string; error?: { message?: string } }
		| undefined;
	if (data?.id_token) return sessionFrom(data.id_token, data.refresh_token || current.refreshToken, current.refreshUrl);
	const message = data?.error?.message ?? `HTTP ${response.status}`;
	if (REJECTED.includes(message.split(' ')[0] ?? '')) {
		// Signed out elsewhere, or the account is gone: nothing to retry.
		await signOut();
		throw new SignedOutError(`ARD session ended: ${message}`);
	}
	throw new Error(`Refreshing the ARD session failed: ${message}`);
}

/**
 * A current ID token, refreshed when it is about to run out. Concurrent
 * callers share one refresh, so a rotated refresh token is never used twice.
 */
export async function idToken(force = false): Promise<string> {
	const current = session;
	if (!current) throw new SignedOutError('Not signed in');
	if (!force && current.expiresAt - Date.now() > REFRESH_MARGIN_MS) return current.idToken;
	refreshing ??= refresh(current)
		.then(async (next) => {
			if (session?.refreshToken === current.refreshToken) {
				session = next;
				await persist();
			}
			return next;
		})
		.finally(() => {
			refreshing = undefined;
		});
	return (await refreshing).idToken;
}

export async function requestDeviceCode(): Promise<DeviceCode> {
	const response = await fetch(`${ACCOUNTS}/device/code?clientId=${CLIENT_ID}`, { signal: AbortSignal.timeout(15_000) });
	const data = (await response.json().catch(() => undefined)) as
		| { user_code?: string; verification_uri?: string; token_uri?: string; expires_in?: number; interval?: number }
		| undefined;
	if (!data?.user_code || !data.verification_uri?.startsWith(`${ACCOUNTS}/`) || !data.token_uri?.startsWith(`${ACCOUNTS}/`)) {
		throw new Error(`ARD gave no sign-in code (HTTP ${response.status})`);
	}
	return {
		userCode: data.user_code,
		verificationUrl: data.verification_uri,
		tokenUrl: data.token_uri,
		expiresAt: Date.now() + (data.expires_in ?? 180) * 1000,
		intervalMs: Math.max(3, data.interval ?? 5) * 1000
	};
}

export type PollResult = 'pending' | 'expired' | Session;

/** One poll of a device code: still waiting, gone, or signed in (and stored). */
export async function pollDeviceCode(code: DeviceCode): Promise<PollResult> {
	if (Date.now() > code.expiresAt) return 'expired';
	const response = await fetch(code.tokenUrl, { signal: AbortSignal.timeout(15_000) });
	const text = await response.text();
	if (response.status === 425 || response.status === 429 || response.status >= 500 || text.includes('authorization_pending')) {
		return 'pending';
	}
	let data: { idToken?: string; refreshToken?: string; refreshUrl?: string } | undefined;
	try {
		data = JSON.parse(text) as typeof data;
	} catch {
		data = undefined;
	}
	if (data?.idToken && data.refreshToken) {
		session = sessionFrom(data.idToken, data.refreshToken, data.refreshUrl);
		await persist();
		return session;
	}
	// Anything else (a 4xx without tokens) means this code is used up.
	return response.status === 404 || response.status === 410 || response.status === 400 ? 'expired' : 'pending';
}
