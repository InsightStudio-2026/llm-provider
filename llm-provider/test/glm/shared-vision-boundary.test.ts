import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';
import ts from 'typescript';

function files(root: string): string[] {
	return readdirSync(root, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(root, entry.name)) : [join(root, entry.name)]);
}

describe('shared vision dependency boundary', () => {
	it('walks all shared imports transitively, including shared network constants and types', () => {
		const visited = new Set<string>(); const backendRoot = resolve('src/glm');
		function visit(file: string) {
			file = resolve(file); if (visited.has(file)) return; visited.add(file);
			expect(file === backendRoot || file.startsWith(backendRoot + sep), relative(process.cwd(), file)).toBe(false);
			const ast = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
			for (const statement of ast.statements) {
				if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
				const specifier = statement.moduleSpecifier.text; if (!specifier.startsWith('.')) continue;
				const target = resolve(dirname(file), specifier);
				const resolved = [target + '.ts', join(target, 'index.ts')].find(existsSync);
				if (resolved) visit(resolved);
			}
		}
		for (const file of [...files('src/shared'), 'src/vision_plugin.ts', 'src/shared_vision_service.ts']) if (file.endsWith('.ts')) visit(file);
	});
	it('owns the common implementation outside the GLM provider tree', () => {
		expect(existsSync('src/glm/provider/vision')).toBe(false);
		expect(existsSync('src/shared/vision/processor.ts')).toBe(true);
		expect(existsSync('src/shared/vision/protocols/client.ts')).toBe(true);
		expect(existsSync('src/shared/replay/markers.ts')).toBe(true);
	});

	it('does not import GLM auth, config, endpoints, provider internals, or automatic service', () => {
		const source = [...files('src/shared/vision'), ...files('src/shared/replay'), 'src/shared_vision_service.ts'].filter(file => file.endsWith('.ts')).map(file => readFileSync(file, 'utf8')).join('\n');
		expect(source).not.toMatch(/glm\/(?:auth|config|endpoint|provider|vision_auto_service)/);
		expect(source).not.toContain('llmProvider.glm.vision');
	});

	it('keeps GLM automatic auth and model selection behind its injected strategy', () => {
		const strategy = readFileSync('src/glm_vision_strategy.ts', 'utf8');
		const publicProcessor = readFileSync('src/shared/vision/processor.ts', 'utf8');
		expect(strategy).toContain('AuthManager');
		expect(strategy).toContain('createVisionService');
		expect(publicProcessor).not.toContain('AuthManager');
		expect(publicProcessor).not.toContain('createVisionService');
	});
});
