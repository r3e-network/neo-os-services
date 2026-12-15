// Run from a full checkout with Node 22.18+ after editing a public article.
// The standalone web build only receives apps/web. Keep this snapshot byte-identical.
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { publicDocSlugs } from '../lib/docs-navigation.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = join(root, 'apps/web/vendor/monorepo/docs');
const slugs = publicDocSlugs();
mkdirSync(output, { recursive: true });
for (const slug of slugs) {
  // docs/NEODID_DID_METHOD.md is a pointer to the repository's pinned specification.
  const source = slug === 'NEODID_DID_METHOD' ? 'vendor/neo-os-did/docs' : 'docs';
  copyFileSync(join(root, source, slug + '.md'), join(output, slug + '.md'));
}
console.log('Synchronized ' + slugs.length + ' public articles.');
