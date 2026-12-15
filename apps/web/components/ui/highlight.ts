import core from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import csharp from 'highlight.js/lib/languages/csharp';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import powershell from 'highlight.js/lib/languages/powershell';
import rust from 'highlight.js/lib/languages/rust';
import typescript from 'highlight.js/lib/languages/typescript';
import yaml from 'highlight.js/lib/languages/yaml';

// The complete language registry is much larger than the rest of the Studio.
// Include the grammars used by service examples and public Markdown, with aliases.
const highlighter = core.newInstance();
for (const [name, grammar] of Object.entries({
  bash,
  csharp,
  javascript,
  json,
  powershell,
  rust,
  typescript,
  yaml,
}))
  highlighter.registerLanguage(name, grammar);

export function highlightSnippet(code: string, language: string) {
  if (!highlighter.getLanguage(language)) return null;
  return highlighter.highlight(code, { language }).value;
}
