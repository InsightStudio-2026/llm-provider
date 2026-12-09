import { mkdir, copyFile } from 'node:fs/promises';

// Imported archive omitted the original release script. Preserve the checked-in
// README verbatim; its relative resource links are valid in the extension package.
const root = new URL('../', import.meta.url);
await mkdir(new URL('dist/', root), { recursive: true });
await copyFile(new URL('README.md', root), new URL('dist/README.marketplace.md', root));
