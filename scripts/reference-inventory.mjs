// Read-only content inventory: never follow dependency junctions or symbolic links.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: node scripts/reference-inventory.mjs <directory> <output.json>');
const root = resolve(input);
const entries = [];
async function fileHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function visit(directory, parent = '', generated = false) {
  for (const name of (await readdir(directory)).sort()) {
    const absolute = join(directory, name);
    const path = parent ? `${parent}/${name}` : name;
    const stat = await lstat(absolute);
    const cached = generated || ['node_modules', 'out', 'dist', 'coverage'].includes(name);
    if (stat.isSymbolicLink()) {
      entries.push({ path, kind: 'link', target: await readlink(absolute), generated: cached });
    } else if (stat.isDirectory()) {
      entries.push({ path, kind: 'directory', generated: cached });
      await visit(absolute, path, cached);
    } else if (stat.isFile()) {
      entries.push({ path, kind: 'file', bytes: stat.size, sha256: await fileHash(absolute), generated: cached });
    } else {
      throw new Error(`Unsupported filesystem object: ${path}`);
    }
  }
}
await visit(root);
const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const files = entries.filter(entry => entry.kind === 'file');
const sources = files.filter(entry => !entry.generated);
const summary = {
  name: basename(root), version: packageJson.version,
  files: files.length, bytes: files.reduce((sum, entry) => sum + entry.bytes, 0),
  links: entries.filter(entry => entry.kind === 'link').length,
  sourceFiles: sources.length, sourceBytes: sources.reduce((sum, entry) => sum + entry.bytes, 0),
  treeSha256: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
};
await writeFile(resolve(output), JSON.stringify({ formatVersion: 1, root, capturedAt: new Date().toISOString(), ...summary, entries }, null, 2) + '\n');
console.log(JSON.stringify(summary));
