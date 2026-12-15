import { ResolverScope } from '@/components/ui/ResolverScope';
import { notFound } from 'next/navigation';
import { publicDocSlugs } from '@/lib/docs-navigation';
import { getDocBySlug } from '@/lib/mdx';
import { MarkdownRenderer } from '@/components/ui/MarkdownRenderer';
import { TableOfContents } from '@/components/ui/TableOfContents';
import { BookOpen } from 'lucide-react';

interface PageProps {
  params: Promise<{ slug: string }>;
}

export function generateStaticParams() {
  return publicDocSlugs().map((slug) => ({ slug }));
}

export default async function MarkdownDocPage({ params }: PageProps) {
  const resolvedParams = await params;
  const doc = getDocBySlug(resolvedParams.slug);

  if (!doc) {
    return notFound();
  }

  return (
    <TableOfContents key={doc.slug}>
      <div className="fade-in" style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '1rem' }}>
          <BookOpen size={14} color="var(--neo-green)" />
          <span
            style={{
              fontSize: '0.7rem',
              fontWeight: 800,
              color: 'var(--text-muted)',
              textTransform: 'uppercase',
              letterSpacing: 0,
              fontFamily: 'var(--font-mono)',
            }}
          >
            EXTENDED DOCUMENTATION
          </span>
        </div>
        {doc.slug === 'NEODID_DID_METHOD' && <ResolverScope showOrigin />}
        <MarkdownRenderer content={doc.content} />
      </div>
    </TableOfContents>
  );
}
