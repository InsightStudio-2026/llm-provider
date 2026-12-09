import { describe, expect, it } from 'vitest';
import { sanitizeForAnthropicDoor, toGeminiFunctionDeclaration, transformSchema } from '../../src/gemini/schema';

describe('toGeminiFunctionDeclaration', () => {
	it('wraps a plain object schema', () => {
		const declaration = toGeminiFunctionDeclaration('get_weather', 'Gets the weather', {
			type: 'object',
			properties: {
				location: { type: 'string', description: 'City name' },
			},
			required: ['location'],
		});
		expect(declaration.name).toBe('get_weather');
		expect(declaration.description).toBe('Gets the weather');
		expect(declaration.parameters).toEqual({
			type: 'OBJECT',
			properties: {
				location: { type: 'STRING', description: 'City name' },
			},
			required: ['location'],
		});
	});

	it('falls back to a description when none is provided', () => {
		const declaration = toGeminiFunctionDeclaration('noop', '', undefined);
		expect(declaration.description).toBe('No description provided.');
		expect(declaration.parameters).toEqual({ type: 'OBJECT', properties: {}, required: [] });
	});

	it('collapses a root array schema onto its items', () => {
		const declaration = toGeminiFunctionDeclaration('bulk', 'd', {
			type: 'array',
			items: {
				type: 'object',
				properties: { path: { type: 'string' } },
			},
		});
		expect(declaration.parameters?.properties).toEqual({ path: { type: 'STRING' } });
	});
});

describe('transformSchema', () => {
	it('maps JSON types onto the Gemini enum', () => {
		for (const [json, gemini] of [
			['string', 'STRING'],
			['number', 'NUMBER'],
			['integer', 'INTEGER'],
			['boolean', 'BOOLEAN'],
			['array', 'ARRAY'],
			['object', 'OBJECT'],
		] as const) {
			expect(transformSchema({ type: json }).type).toBe(gemini);
		}
	});

	it('keeps string enums and drops non-string values', () => {
		expect(transformSchema({ type: 'string', enum: ['a', 1, 'b', null] }).enum).toEqual(['a', 'b']);
	});

	it('flattens anyOf unions into Gemini anyOf', () => {
		const schema = transformSchema({
			anyOf: [{ type: 'string' }, { type: 'object', properties: { url: { type: 'string' } } }],
			description: 'either',
		});
		expect(schema.anyOf).toEqual([{ type: 'STRING' }, { type: 'OBJECT', properties: { url: { type: 'STRING' } } }]);
		expect(schema.description).toBe('either');
	});

	it('approximates allOf by its first member', () => {
		const schema = transformSchema({
			allOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'object', properties: { b: { type: 'number' } } }],
		});
		expect(schema.type).toBe('OBJECT');
		expect(Object.keys(schema.properties ?? {})).toEqual(['a']);
	});

	it('turns type arrays into a nullable concrete schema', () => {
		// A single non-null member collapses to the concrete schema (no
		// one-element anyOf), matching the fork's converter behaviour.
		const schema = transformSchema({ type: ['string', 'null'] });
		expect(schema).toEqual({ type: 'STRING', nullable: true });
		expect(transformSchema({ type: ['string', 'number', 'null'] }).anyOf).toEqual([
			{ type: 'STRING' },
			{ type: 'NUMBER' },
		]);
	});

	it('marks explicit null schemas', () => {
		expect(transformSchema({ type: 'null' })).toEqual({ type: 'NULL' });
	});

	it('degrades unknown type keywords to STRING instead of throwing', () => {
		expect(transformSchema({ type: 'mystery' }).type).toBe('STRING');
	});

	it('transforms nested array items', () => {
		const schema = transformSchema({
			type: 'array',
			items: { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' } } } },
		});
		expect(schema.items?.properties?.tags).toEqual({ type: 'ARRAY', items: { type: 'STRING' } });
	});

	it('propagates descriptions onto single alternatives', () => {
		const schema = transformSchema({ type: 'string', description: 'a value' });
		expect(schema.description).toBe('a value');
	});
});
describe('sanitizeForAnthropicDoor (1.5.38)', () => {
        it('drops nullable, degrades NULL to STRING, strips empty required/enum', () => {
                const sanitized = sanitizeForAnthropicDoor({
                        type: 'OBJECT',
                        nullable: true,
                        properties: {
                                gone: { type: 'NULL' },
                                mode: { type: 'STRING', enum: [] },
                        },
                        required: [],
                });
                expect(sanitized.nullable).toBeUndefined();
                expect(sanitized.required).toBeUndefined();
                expect(sanitized.properties?.gone).toEqual({ type: 'STRING' });
                expect(sanitized.properties?.mode?.enum).toBeUndefined();
        });

        it('filters required names absent from properties and collapses anyOf onto the first branch', () => {
                const sanitized = sanitizeForAnthropicDoor({
                        type: 'OBJECT',
                        properties: { keep: { type: 'STRING' } },
                        required: ['keep', 'ghost'],
                });
                expect(sanitized.required).toEqual(['keep']);

                const collapsed = sanitizeForAnthropicDoor({ anyOf: [{ type: 'STRING' }, { type: 'NUMBER' }], description: 'd' });
                expect(collapsed).toEqual({ type: 'STRING', description: 'd' });
        });

        it('collapses anyOf nested inside array items (the 1.5.38 live offender)', () => {
                const sanitized = sanitizeForAnthropicDoor({
                        type: 'ARRAY',
                        items: {
                                anyOf: [
                                        { type: 'STRING', description: 'Shorthand SQL query string' },
                                        { type: 'OBJECT', properties: { sql: { type: 'STRING' } }, required: ['sql'] },
                                ],
                        },
                });
                expect(sanitized.items).toEqual({ type: 'STRING', description: 'Shorthand SQL query string' });
        });

        it('sanitizes nested items recursively', () => {
                const sanitized = sanitizeForAnthropicDoor({
                        type: 'ARRAY',
                        items: { type: 'STRING', nullable: true },
                });
                expect(sanitized.items).toEqual({ type: 'STRING' });
        });
});