import { describe, expect, it } from 'vitest';
import { variantHeightsOf } from './api';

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
