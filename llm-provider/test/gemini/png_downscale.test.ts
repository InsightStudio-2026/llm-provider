import { describe, expect, it } from 'vitest';
import { deflateSync, inflateSync } from 'node:zlib';
import vscode from 'vscode';
import { downscalePng } from '../../src/gemini/png_downscale';
import { convertMessages } from '../../src/gemini/convert';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length, 0);
	header.write(type, 4, 'latin1');
	return Buffer.concat([header, body, Buffer.alloc(4)]);
}

/** Minimal PNG writer (filter 0 rows); CRCs are zero — the downscaler does not verify them. */
function makePng(width: number, height: number, colorType: number, pixel: (x: number, y: number) => number[], opts: { bitDepth?: number; interlace?: number } = {}): Uint8Array {
	const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]!;
	const raw = Buffer.alloc(height * (width * channels + 1));
	for (let y = 0; y < height; y++) {
		const base = y * (width * channels + 1);
		for (let x = 0; x < width; x++) {
			pixel(x, y).forEach((value, c) => (raw[base + 1 + x * channels + c] = value));
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = opts.bitDepth ?? 8;
	ihdr[9] = colorType;
	ihdr[12] = opts.interlace ?? 0;
	return new Uint8Array(Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))]));
}

/** Decode an encoder output (8-bit, non-interlaced) back to raw pixels. */
function decode(png: Uint8Array): { width: number; height: number; colorType: number; pixels: Buffer } {
	const buf = Buffer.from(png);
	let offset = 8;
	let width = 0;
	let height = 0;
	let colorType = 0;
	const idat: Buffer[] = [];
	while (offset < buf.length) {
		const length = buf.readUInt32BE(offset);
		const type = buf.toString('latin1', offset + 4, offset + 8);
		const body = buf.subarray(offset + 8, offset + 8 + length);
		if (type === 'IHDR') {
			width = body.readUInt32BE(0);
			height = body.readUInt32BE(4);
			colorType = body[9];
		} else if (type === 'IDAT') {
			idat.push(body);
		}
		offset += 12 + length;
	}
	const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]!;
	const raw = inflateSync(Buffer.concat(idat));
	const stride = width * channels;
	const pixels = Buffer.alloc(height * stride);
	const prev = Buffer.alloc(stride);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		const cur = pixels.subarray(y * stride, (y + 1) * stride);
		for (let i = 0; i < stride; i++) {
			const a = i >= channels ? cur[i - channels] : 0;
			const b = prev[i];
			const c = i >= channels ? prev[i - channels] : 0;
			const p = a + b - c;
			const pa = Math.abs(p - a);
			const pb = Math.abs(p - b);
			const pc = Math.abs(p - c);
			const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
			const predictor = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth : 0;
			cur[i] = (line[i] + predictor) & 0xff;
		}
		cur.copy(prev);
	}
	return { width, height, colorType, pixels };
}

describe('downscalePng', () => {
	it('scales the long edge to maxEdge and preserves block averages (RGB)', () => {
		// Left half black, right half white, height 2× width.
		const src = makePng(64, 128, 2, (x) => (x < 32 ? [0, 0, 0] : [255, 255, 255]));
		const result = downscalePng(src, 32)!;
		expect(result.to).toEqual({ width: 16, height: 32 });
		const out = decode(result.data);
		expect(out).toMatchObject({ width: 16, height: 32, colorType: 2 });
		expect(out.pixels[0]).toBe(0);
		expect(out.pixels[(16 - 1) * 3]).toBe(255);
	});

	it('averages exactly across non-integer ratios', () => {
		const src = makePng(100, 30, 0, () => [200]);
		const result = downscalePng(src, 40)!;
		const out = decode(result.data);
		expect(out.width).toBe(40);
		expect(out.height).toBe(12);
		expect([...out.pixels].every((v) => v === 200)).toBe(true);
	});

	it('keeps alpha and gray+alpha channel layouts', () => {
		const rgba = decode(downscalePng(makePng(80, 40, 6, () => [10, 20, 30, 128]), 20)!.data);
		expect(rgba.colorType).toBe(6);
		expect([...rgba.pixels.subarray(0, 4)]).toEqual([10, 20, 30, 128]);
		const ga = decode(downscalePng(makePng(80, 40, 4, () => [77, 200]), 20)!.data);
		expect(ga.colorType).toBe(4);
		expect([...ga.pixels.subarray(0, 2)]).toEqual([77, 200]);
	});

	it('leaves small, interlaced, 16-bit and non-PNG inputs alone', () => {
		expect(downscalePng(makePng(20, 20, 2, () => [1, 2, 3]), 32)).toBeUndefined();
		expect(downscalePng(makePng(64, 64, 2, () => [1, 2, 3], { interlace: 1 }), 32)).toBeUndefined();
		expect(downscalePng(makePng(64, 64, 2, () => [1, 2, 3], { bitDepth: 16 }), 32)).toBeUndefined();
		expect(downscalePng(new Uint8Array([0xff, 0xd8, 0xff, ...new Array(64).fill(0)]), 32)).toBeUndefined();
	});

	it('is deterministic and never throws on corrupt data', () => {
		const src = makePng(90, 60, 2, (x, y) => [x % 256, y % 256, (x * y) % 256]);
		const first = downscalePng(src, 30)!;
		const second = downscalePng(new Uint8Array(src), 30)!;
		expect(Buffer.from(first.data).equals(Buffer.from(second.data))).toBe(true);
		const corrupt = new Uint8Array(src);
		corrupt.fill(7, 40);
		expect(() => downscalePng(corrupt, 30)).not.toThrow();
	});
});

describe('convertMessages image normalization (1.5.56)', () => {
	it('sends an oversized tool-result PNG downscaled and leaves a small one untouched', () => {
		const big = makePng(3000, 600, 2, () => [9, 9, 9]);
		const small = makePng(40, 40, 2, () => [9, 9, 9]);
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [new vscode.LanguageModelToolCallPart('c1', 'view_image', {}), new vscode.LanguageModelToolCallPart('c2', 'view_image', {})],
		} as vscode.LanguageModelChatRequestMessage;
		const results = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [
				new vscode.LanguageModelToolResultPart('c1', [new vscode.LanguageModelDataPart(big, 'image/png')]),
				new vscode.LanguageModelToolResultPart('c2', [new vscode.LanguageModelDataPart(small, 'image/png')]),
			],
		} as vscode.LanguageModelChatRequestMessage;
		const logs: [string, unknown][] = [];
		const { contents } = convertMessages([assistant, results], { get: () => undefined }, (message, data) => logs.push([message, data]));
		const images = contents[1].parts.filter((part) => part.inlineData).map((part) => decode(Buffer.from(part.inlineData!.data, 'base64')));
		expect(images.map((image) => `${image.width}x${image.height}`)).toEqual(['2576x515', '40x40']);
		expect(logs.find(([message]) => message === 'gemini.image_downscaled')?.[1]).toMatchObject({ from: '3000x600', to: '2576x515' });
	});
});
