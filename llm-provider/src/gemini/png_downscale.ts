/**
 * Deterministic PNG downscaler (pure `node:zlib`, no host dependency).
 *
 * Oversized tool-result screenshots re-ride every turn of a stateless agent
 * loop; Antigravity normalizes them to a 2576 px long edge before sending
 * (live 2026-11-03: 2674×4220 → 1632×2576). Same input always yields the
 * same bytes, so the request prefix stays cache-stable across turns.
 */

import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

export const DOWNSCALE_MAX_EDGE = 2576;
const MAX_SOURCE_PIXELS = 40_000_000;
const CACHE_LIMIT = 32;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };

export interface DownscaledPng {
	readonly data: Uint8Array;
	readonly from: { width: number; height: number };
	readonly to: { width: number; height: number };
}

const cache = new Map<string, DownscaledPng | null>();

/** Downscale a PNG whose long edge exceeds `maxEdge`; undefined when not applicable or on any failure. */
export function downscalePng(
	data: Uint8Array,
	maxEdge = DOWNSCALE_MAX_EDGE,
	log?: (message: string, info?: unknown) => void,
): DownscaledPng | undefined {
	if (data.byteLength < 33 || !Buffer.from(data.buffer, data.byteOffset, 8).equals(SIGNATURE)) {
		return undefined;
	}
	const key = `${maxEdge}:${createHash('sha256').update(data).digest('hex')}`;
	if (cache.has(key)) {
		const hit = cache.get(key)!;
		cache.delete(key);
		cache.set(key, hit);
		return hit ?? undefined;
	}
	let result: DownscaledPng | null = null;
	try {
		result = compute(Buffer.from(data.buffer, data.byteOffset, data.byteLength), maxEdge);
	} catch {
		result = null;
	}
	cache.set(key, result);
	if (cache.size > CACHE_LIMIT) {
		cache.delete(cache.keys().next().value as string);
	}
	if (result) {
		log?.('gemini.image_downscaled', {
			from: `${result.from.width}x${result.from.height}`,
			to: `${result.to.width}x${result.to.height}`,
			bytesIn: data.byteLength,
			bytesOut: result.data.byteLength,
		});
	}
	return result ?? undefined;
}

function compute(png: Buffer, maxEdge: number): DownscaledPng | null {
	let offset = 8;
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = -1;
	let interlace = 0;
	const idat: Buffer[] = [];
	while (offset + 8 <= png.length) {
		const length = png.readUInt32BE(offset);
		const type = png.toString('latin1', offset + 4, offset + 8);
		const body = png.subarray(offset + 8, offset + 8 + length);
		if (body.length !== length) {
			return null;
		}
		if (type === 'IHDR') {
			width = body.readUInt32BE(0);
			height = body.readUInt32BE(4);
			bitDepth = body[8];
			colorType = body[9];
			interlace = body[12];
		} else if (type === 'IDAT') {
			idat.push(body);
		} else if (type === 'IEND') {
			break;
		}
		offset += 12 + length;
	}
	const channels = CHANNELS[colorType];
	if (!channels || bitDepth !== 8 || interlace !== 0 || width === 0 || height === 0 || idat.length === 0) {
		return null;
	}
	if (Math.max(width, height) <= maxEdge || width * height > MAX_SOURCE_PIXELS) {
		return null;
	}
	const scale = maxEdge / Math.max(width, height);
	const outW = Math.max(1, Math.round(width * scale));
	const outH = Math.max(1, Math.round(height * scale));
	const raw = inflateSync(Buffer.concat(idat));
	const stride = width * channels;
	if (raw.length < height * (stride + 1)) {
		return null;
	}

	const sx = width / outW;
	const sy = height / outH;
	const columns = spans(width, outW, sx);
	const out = Buffer.alloc(outH * outW * channels);
	const area = sx * sy;
	let accRow = -1;
	let acc = new Float64Array(outW * channels);
	let nextAcc = new Float64Array(outW * channels);
	let prev = Buffer.alloc(stride);
	let cur = Buffer.alloc(stride);
	const rowSum = new Float64Array(outW * channels);

	const flush = (row: number, buffer: Float64Array): void => {
		const base = row * outW * channels;
		for (let i = 0; i < buffer.length; i++) {
			out[base + i] = Math.min(255, Math.max(0, Math.round(buffer[i] / area)));
		}
	};

	for (let y = 0; y < height; y++) {
		unfilter(raw, y * (stride + 1), cur, prev, channels);
		rowSum.fill(0);
		for (let ox = 0; ox < outW; ox++) {
			for (const [sxIndex, weight] of columns[ox]) {
				const s = sxIndex * channels;
				const d = ox * channels;
				for (let c = 0; c < channels; c++) {
					rowSum[d + c] += cur[s + c] * weight;
				}
			}
		}
		const top = y / sy;
		const bottom = (y + 1) / sy;
		for (let oy = Math.floor(top); oy < Math.min(outH, Math.ceil(bottom)); oy++) {
			const weight = (Math.min(bottom, oy + 1) - Math.max(top, oy)) * sy;
			if (weight <= 0) {
				continue;
			}
			if (accRow < 0) {
				accRow = oy;
			}
			while (oy > accRow + 1) {
				flush(accRow, acc);
				[acc, nextAcc] = [nextAcc, acc];
				nextAcc.fill(0);
				accRow += 1;
			}
			const target = oy === accRow ? acc : nextAcc;
			for (let i = 0; i < rowSum.length; i++) {
				target[i] += rowSum[i] * weight;
			}
		}
		const done = Math.floor(bottom) - 1;
		while (accRow >= 0 && accRow <= done && accRow < outH) {
			flush(accRow, acc);
			[acc, nextAcc] = [nextAcc, acc];
			nextAcc.fill(0);
			accRow += 1;
		}
		[prev, cur] = [cur, prev];
	}
	while (accRow >= 0 && accRow < outH) {
		flush(accRow, acc);
		[acc, nextAcc] = [nextAcc, acc];
		nextAcc.fill(0);
		accRow += 1;
	}

	const encoded = encode(out, outW, outH, channels, colorType);
	if (encoded.length >= png.length) {
		return null;
	}
	return { data: new Uint8Array(encoded), from: { width, height }, to: { width: outW, height: outH } };
}

/** Per output index: source indices and their overlap weights (in source pixels). */
function spans(source: number, target: number, ratio: number): [number, number][][] {
	const result: [number, number][][] = [];
	for (let o = 0; o < target; o++) {
		const start = o * ratio;
		const end = Math.min(source, (o + 1) * ratio);
		const entries: [number, number][] = [];
		for (let s = Math.floor(start); s < Math.ceil(end); s++) {
			const weight = Math.min(end, s + 1) - Math.max(start, s);
			if (weight > 0) {
				entries.push([s, weight]);
			}
		}
		result.push(entries);
	}
	return result;
}

function unfilter(raw: Buffer, offset: number, cur: Buffer, prev: Buffer, bpp: number): void {
	const filter = raw[offset];
	const line = raw.subarray(offset + 1, offset + 1 + cur.length);
	for (let i = 0; i < cur.length; i++) {
		const a = i >= bpp ? cur[i - bpp] : 0;
		const b = prev[i];
		const c = i >= bpp ? prev[i - bpp] : 0;
		let value = line[i];
		switch (filter) {
			case 1:
				value += a;
				break;
			case 2:
				value += b;
				break;
			case 3:
				value += (a + b) >> 1;
				break;
			case 4:
				value += paeth(a, b, c);
				break;
			default:
				break;
		}
		cur[i] = value & 0xff;
	}
}

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function encode(pixels: Buffer, width: number, height: number, channels: number, colorType: number): Buffer {
	const stride = width * channels;
	const filtered = Buffer.alloc(height * (stride + 1));
	const candidate = Buffer.alloc(stride);
	const best = Buffer.alloc(stride);
	const zero = Buffer.alloc(stride);
	for (let y = 0; y < height; y++) {
		const row = pixels.subarray(y * stride, (y + 1) * stride);
		const up = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : zero;
		let bestFilter = 0;
		let bestScore = Infinity;
		for (const filter of [0, 1, 2, 4]) {
			let score = 0;
			for (let i = 0; i < stride; i++) {
				const a = i >= channels ? row[i - channels] : 0;
				const b = up[i];
				const c = i >= channels ? up[i - channels] : 0;
				const predictor = filter === 1 ? a : filter === 2 ? b : filter === 4 ? paeth(a, b, c) : 0;
				const value = (row[i] - predictor) & 0xff;
				candidate[i] = value;
				score += value < 128 ? value : 256 - value;
			}
			if (score < bestScore) {
				bestScore = score;
				bestFilter = filter;
				candidate.copy(best);
			}
		}
		const base = y * (stride + 1);
		filtered[base] = bestFilter;
		best.copy(filtered, base + 1);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = colorType;
	return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(filtered)), chunk('IEND', Buffer.alloc(0))]);
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

function chunk(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length, 0);
	header.write(type, 4, 'latin1');
	let crc = 0xffffffff;
	for (const byte of header.subarray(4)) {
		crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	}
	for (const byte of body) {
		crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	}
	const trailer = Buffer.alloc(4);
	trailer.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
	return Buffer.concat([header, body, trailer]);
}
