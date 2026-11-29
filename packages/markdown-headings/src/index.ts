import MarkdownIt from 'markdown-it';
import type { Token } from 'markdown-it';

/** Extract visible Markdown headings without rendering HTML or following links. */
export function markdownHeadings(source: string): readonly { level: number; text: string }[] {
  const tokens = headingParser.parse(source, {});
  const plainText = (children: readonly Token[]): string => children.map(token => {
    if (token.type === 'text' || token.type === 'code_inline') return token.content;
    if (token.type === 'softbreak' || token.type === 'hardbreak') return ' ';
    return token.children === null ? '' : plainText(token.children);
  }).join('');
  return tokens.flatMap((token, index) => {
    if (token.type !== 'heading_open') return [];
    const text = plainText(tokens[index + 1]?.children ?? []).trim();
    return text === '' ? [] : [{ level: Number(token.tag.slice(1)), text }];
  });
}

const headingParser = new MarkdownIt({ html: false });
