import fs from 'fs';
import path from 'path';
import matter from 'gray-matter';
import { publicDocSlugs } from './docs-navigation';

const docsDirectory = path.join(process.cwd(), '../../docs');
const packagedDocs = new Set(publicDocSlugs());

export function getDocBySlug(slug: string) {
  const realSlug = slug.replace(/\.md$/, '');

  // Doc slugs are flat filenames under docs/. The /docs/r/[slug] route is
  // public and unauthenticated, so reject anything containing path separators
  // or parent-directory segments before touching the filesystem to prevent
  // traversal to arbitrary .md files on the host.
  if (!/^[A-Za-z0-9._-]+$/.test(realSlug) || realSlug.includes('..')) {
    return null;
  }

  // Vercel builds from apps/web alone. The published set is also used for
  // static generation so the source matches the traced production files.
  // A full checkout can still preview other local articles.
  const docsRoot = packagedDocs.has(realSlug)
    ? path.resolve(process.cwd(), 'vendor/monorepo/docs')
    : path.resolve(docsDirectory);
  const fullPath = path.resolve(docsRoot, `${realSlug}.md`);

  // Defense in depth: ensure the resolved path stays inside the docs directory.
  if (!fullPath.startsWith(docsRoot + path.sep)) {
    return null;
  }

  if (!fs.existsSync(fullPath)) {
    return null;
  }

  const fileContents = fs.readFileSync(fullPath, 'utf8');
  const { data, content } = matter(fileContents);

  // The pinned method spec includes historical gateway examples. Adapt the
  // displayed origin only, keeping both the source and packaged copy verbatim.
  const article =
    realSlug === 'NEODID_DID_METHOD'
      ? content.replaceAll(
          'https://oracle.meshmini.app/mainnet/neodid/resolve?',
          '$SERVICES_ORIGIN/api/neodid/resolve?'
        )
      : content;
  return { slug: realSlug, meta: data, content: article };
}
