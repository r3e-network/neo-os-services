import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { publicDocSlugs } from '../lib/docs-navigation';
import { getDocBySlug } from '../lib/mdx';
import { generateStaticParams } from '../app/docs/r/[slug]/page';

const app = path.resolve(__dirname, '..');
const repo = path.resolve(app, '../..');
const snapshot = path.join(app, 'vendor/monorepo/docs');
const slugs = publicDocSlugs();

describe('Public developer articles', () => {
  it('packages exactly the public routes and pre-renders them', () => {
    expect(
      readdirSync(snapshot)
        .filter((f) => f.endsWith('.md'))
        .sort()
    ).toEqual(slugs.map((slug) => slug + '.md'));
    expect(generateStaticParams()).toEqual(slugs.map((slug) => ({ slug })));
  });
  it.each(slugs)('serves the standalone snapshot for %s', (slug) => {
    expect(getDocBySlug(slug)?.content.trim()).toBeTruthy();
    expect(getDocBySlug(slug + '.md')).toEqual(getDocBySlug(slug));
  });
  it.runIf(existsSync(path.join(repo, 'docs/USER_GUIDE.md')))(
    'matches the source articles byte-for-byte in a full checkout',
    () => {
      for (const slug of slugs) {
        const directory = slug === 'NEODID_DID_METHOD' ? 'vendor/neo-os-did/docs' : 'docs';
        const source = readFileSync(path.join(repo, directory, slug + '.md'));
        const data = readFileSync(path.join(snapshot, slug + '.md'));
        expect(
          data.equals(source),
          slug + ' is stale. Run node apps/web/scripts/sync-public-docs.mjs'
        ).toBe(true);
      }
    }
  );
});

it('renders the pinned resolver examples against the Services website without a network override', () => {
  const rendered = getDocBySlug('NEODID_DID_METHOD')!.content;
  expect(rendered).not.toContain('/mainnet/neodid/resolve');
  const examples = Array.from(
    rendered.matchAll(/curl "(\$SERVICES_ORIGIN[^"]+)"/g),
    (match) => new URL(match[1].slice('$SERVICES_ORIGIN'.length), 'https://services.invalid')
  );
  expect(examples).toHaveLength(2);
  for (const url of examples) {
    expect(url.pathname).toBe('/api/neodid/resolve');
    expect(url.searchParams.get('did')).toMatch(/^did:morpheus:neo_n3:/);
    expect([...url.searchParams.keys()].every((name) => name === 'did' || name === 'format')).toBe(
      true
    );
  }
  expect(examples[1].searchParams.get('format')).toBe('document');
});
