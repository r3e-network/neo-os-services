import { createHash } from 'node:crypto';

// A weak validator can cover the same JSON across compressed and plain responses.
export function jsonTag(json: string): string {
  return 'W/"' + createHash('sha256').update(json).digest('base64url') + '"';
}

export function matchesJsonTag(request: Request, tag: string | undefined): boolean {
  const condition = request.headers.get('if-none-match');
  if (!tag || !condition) return false;
  return (
    condition.trim() === '*' ||
    condition.split(',').some((value) => value.trim().replace(/^W\//, '') === tag.slice(2))
  );
}
