import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { localizeReasoningSchema } from '../../src/ui_language';

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const base = JSON.parse(readFileSync('test/fixtures/configuration-contract-1.1.1.json', 'utf8'));
const dictionaries = ['package.nls.json', 'package.nls.zh-cn.json'].map(file => JSON.parse(readFileSync(file, 'utf8')));
const displayFields = new Set(['title', 'description', 'markdownDescription', 'enumDescriptions', 'markdownEnumDescriptions', 'enumItemLabels', 'deprecationMessage', 'markdownDeprecationMessage']);
function contract(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(contract);
	if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !displayFields.has(key)).map(([key, item]) => [key, contract(item)]));
	return value;
}
function visit(value: unknown, callback: (object: Record<string, any>) => void) {
	if (!value || typeof value !== 'object') return;
	callback(value as Record<string, any>);
	for (const item of Object.values(value)) visit(item, callback);
}
const hasChinese = (text: string) => /\p{Script=Han}/u.test(text);

describe('Chinese presentation without configuration migration', () => {
	it('preserves the complete settings contract, including IDs, defaults, enum values, limits and scopes', () => {
		expect(contract(manifest.contributes.configuration)).toEqual(base);
	});
	it.each([0, 1])('resolves all contributed UI prose to Chinese with dictionary %s', index => {
		const dictionary = dictionaries[index]; let checked = 0;
		visit(manifest, node => {
			for (const key of [...displayFields, 'label', 'category']) {
				if (!(key in node)) continue;
				for (const value of Array.isArray(node[key]) ? node[key] : [node[key]]) {
					if (typeof value !== 'string') continue;
					const text = value.startsWith('%') && value.endsWith('%') ? dictionary[value.slice(1, -1)] : value;
					expect(typeof text, value).toBe('string'); expect(hasChinese(text), value).toBe(true); checked++;
				}
			}
		});
		expect(checked).toBeGreaterThan(150);
	});
	it('provides matching Chinese labels for every string enum without changing its stored values', () => {
		visit(manifest.contributes.configuration, node => {
			if (!Array.isArray(node.enum) || !node.enum.every((value: unknown) => typeof value === 'string')) return;
			expect(node.enumItemLabels).toHaveLength(node.enum.length);
		});
	});
	it('keeps every historical release available in Chinese and preserves linked English documents', () => {
		const zh = readFileSync('CHANGELOG.md', 'utf8'); const en = readFileSync('CHANGELOG.en.md', 'utf8');
		const versions = (text: string) => text.split(/\r?\n/).filter(line => line.startsWith('## [')).map(line => line.slice(4, line.indexOf(']'))).filter(value => /^\d/.test(value));
		expect(versions(zh)).toEqual(versions(en)); expect(versions(zh).length).toBeGreaterThan(25);
		for (const file of ['README.md', 'CHANGELOG.md', 'resources/walkthrough/set-api-key.md', 'resources/walkthrough/pick-model.md', 'resources/walkthrough/tune-effort.md']) {
			const headings = readFileSync(file, 'utf8').split(/\r?\n/).filter(line => /^#{1,3} /.test(line));
			for (const heading of headings) expect(hasChinese(heading) || heading === '# LLM Provider' || /^## \[\d/.test(heading), `${file}: ${heading}`).toBe(true);
		}
		expect(readFileSync('README.md', 'utf8')).toContain('(README.en.md)'); expect(zh).toContain('(CHANGELOG.en.md)');
	});
	it('localizes model effort metadata without mutating supported values or the source catalog', () => {
		const source = { properties: { reasoningEffort: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'high', group: 'navigation', enumItemLabels: ['None', 'Low', 'Medium', 'High', 'Extra High', 'Max'] } } };
		const localized = localizeReasoningSchema(source, 'zh-CN') as typeof source;
		expect(localized.properties.reasoningEffort.enumItemLabels).toEqual(['关闭思考', '低', '中', '高', '更高', '最高']);
		expect(localized.properties.reasoningEffort.enum).toEqual(source.properties.reasoningEffort.enum);
		expect(localized.properties.reasoningEffort.default).toBe('high'); expect(source.properties.reasoningEffort.enumItemLabels[0]).toBe('None');
		expect(localizeReasoningSchema(source, 'en')).toBe(source);
	});
});
