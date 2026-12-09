// Dependency-free checks of repository boundaries and root command targets.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const rootPackage = readJson('package.json');
function gitIgnoreStatus(path) {
  const result = spawnSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: root });
  if (result.error) throw result.error;
  assert.ok(result.status === 0 || result.status === 1, `git check-ignore failed: ${result.stderr}`);
  return result.status;
}
assert.equal(rootPackage.private, true, 'Root package must not be published');
assert.equal(rootPackage.workspaces, undefined, 'The root is only a command forwarder');
assert.ok(!existsSync(`${root}/deepseek`), 'The retired directory name must not become a compatibility entry');
for (const reference of ['qwen', 'GLM-for-copilot-main']) {
  assert.ok(!existsSync(`${root}/${reference}`), `Archived reference must not return as an active root project: ${reference}`);
}
const folders = readJson('LLM-adapter.code-workspace').folders;
for (const folder of folders) assert.ok(existsSync(`${root}/${folder.path}`), folder.path);

for (const [directory, lock, manager, key] of [
  ['llm-provider', 'package-lock.json', 'npm --prefix', 'extension'],
]) {
  const manifest = readJson(`${directory}/package.json`);
  for (const path of [lock, '.vscodeignore', 'src/extension.ts', 'tsconfig.json']) {
    assert.ok(existsSync(`${root}/${directory}/${path}`), `Missing ${directory}/${path}`);
  }
  assert.ok(!existsSync(`${root}/${directory}/.git`), `Unexpected nested Git repository: ${directory}`);
  assert.equal(manifest.main, './out/extension.js');
  assert.ok(manifest.scripts.compile && manifest.scripts.test, `Missing build/test: ${directory}`);
  assert.equal(rootPackage.scripts[`build:${key}`], `${manager} ${directory} run compile`);
  assert.equal(rootPackage.scripts[`test:${key}`], `${manager} ${directory} test`);
  for (const artifact of ['node_modules/probe.js', 'out/extension.js', 'dist/probe.vsix', '.env']) {
    assert.equal(gitIgnoreStatus(`${directory}/${artifact}`), 0, `Artifact not ignored: ${directory}/${artifact}`);
  }
}
for (const source of ['scripts/check-workspace.mjs', 'llm-provider/scripts/prepare-icon.mjs', 'llm-provider/src/qwen.ts', 'llm-provider/src/glm.ts']) {
  assert.equal(gitIgnoreStatus(source), 1, `Source unexpectedly ignored: ${source}`);
}
const index = execFileSync('git', ['ls-files', '--stage'], { cwd: root, encoding: 'utf8' });
assert.ok(!/^160000 /m.test(index), 'Unexpected Git submodule');
console.log('Workspace boundaries, command targets and Git ignore rules: PASS');
