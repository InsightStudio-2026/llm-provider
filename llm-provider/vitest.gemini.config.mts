import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
	test: {
		include: ['test/gemini/**/*.test.ts'],
		environment: 'node',
		globals: false,
		alias: {
			vscode: fileURLToPath(new URL('./test/glm/support/vscode.mock.ts', import.meta.url)),
		},
	},
});
