import MarkdownIt from 'markdown-it';
import type { Token } from 'markdown-it';
import { installMathSyntax } from './mathSyntax';

export { markdownHeadings } from '@dsh-companion/markdown-headings';

export interface FileLinkTarget {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
}

/** Parses a model-authored local file reference without interpreting command or network URIs. */
export function parseFileLinkTarget(href: string): FileLinkTarget | undefined {
  if (href.length === 0 || href.length > 4096 || /[\u0000-\u001f\u007f]/u.test(href)) return undefined;
  if (href.startsWith('#')) return undefined;
  if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) return undefined;
  if (/^[a-z][a-z\d+.-]*:/i.test(href) && !/^file:\/\//i.test(href) && !/^[a-z]:[\\/]/i.test(href)) return undefined;
  const lineMatch = href.match(/(?:(#L)([1-9]\d{0,8})(?:-L([1-9]\d{0,8}))?|(:)([1-9]\d{0,8}))$/i);
  if (lineMatch === null && /#L\d/i.test(href)) return undefined;
  const rawPath = lineMatch === null ? href : href.slice(0, -lineMatch[0].length);
  let path: string;
  try {
    if (/^file:\/\//i.test(rawPath)) {
      const url = new URL(rawPath);
      if (url.protocol !== 'file:' || (url.hostname !== '' && url.hostname !== 'localhost') || url.search || url.hash) return undefined;
      path = decodeURIComponent(url.pathname);
    } else {
      path = decodeURIComponent(rawPath);
    }
  } catch {
    return undefined;
  }
  if (path.length === 0 || /[\u0000-\u001f\u007f]/u.test(path)) return undefined;
  if (/^[\\/]{2}/u.test(path) || path.startsWith('\\') || path.startsWith('#')) return undefined;
  if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return undefined;
  const line = lineMatch === null ? undefined : Number(lineMatch[2] ?? lineMatch[5]);
  const endLine = lineMatch?.[3] === undefined ? undefined : Number(lineMatch[3]);
  if (line !== undefined && endLine !== undefined && endLine < line) return undefined;
  return { path, ...(line === undefined ? {} : { line }), ...(endLine === undefined ? {} : { endLine }) };
}

export type MarkdownLinkTarget = ({ readonly kind: 'file' } & FileLinkTarget)
  | { readonly kind: 'external'; readonly href: string };
export interface MarkdownPolicy {
  /** Explicit trusted-host opt-in; emits inert local raster placeholders only. */
  readonly allowLocalImages?: boolean;
  /** Emit inert HTTPS image placeholders with an explicit load action. */
  readonly allowExternalImageActions?: boolean;
  /** Trusted host decoration, applied only to validated links. */
  readonly decorateLink?: (token: Token, target: MarkdownLinkTarget) => void;
}
export interface MarkdownRenderer {
  render(source: string): string;
  portable(source: string): string;
}

function markFileLink(token: Token, target: FileLinkTarget): void {
  token.attrSet('href', '#');
  token.attrSet('class', 'dsh-file-link');
  token.attrSet('data-file-path', target.path);
  if (target.line !== undefined) token.attrSet('data-file-line', String(target.line));
  if (target.endLine !== undefined) token.attrSet('data-file-end-line', String(target.endLine));
  token.attrSet('title', target.path + (target.line === undefined ? ''
    : `:${target.line}${target.endLine === undefined ? '' : `-${target.endLine}`}`));
}

function closedMermaidFence(token: Token, source: string): boolean {
  if (token.info.trim().split(/\s+/u)[0]?.toLowerCase() !== 'mermaid' || token.map === null) return false;
  const lines = source.split(/\r?\n/u);
  const closing = lines[token.map[1] - 1] ?? '';
  const marker = token.markup[0] === '~' ? '~' : '`';
  const match = closing.match(/^ {0,3}(`+|~+)\s*$/u);
  return match !== null && match[1][0] === marker && match[1].length >= token.markup.length;
}

/** Browser-only Markdown renderer; model text never becomes HTML or fetched images. */
export function createMarkdownRenderer(policy: 'browser' | MarkdownPolicy = 'browser'): MarkdownRenderer {
  const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
  const portableMarkdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
  for (const engine of [markdown, portableMarkdown]) {
    installMathSyntax(engine, engine === portableMarkdown);
    const validate = engine.validateLink.bind(engine);
    engine.validateLink = href => /^https?:\/\//i.test(href)
      ? validate(href) : !href.startsWith('//') && !href.startsWith('\\') && parseFileLinkTarget(href) !== undefined;
    engine.renderer.rules.image = (tokens, index, options, _environment, renderer) =>
      engine.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children ?? [], options, _environment));
  }
  if (policy !== 'browser' && (policy.allowLocalImages || policy.allowExternalImageActions)) {
    markdown.renderer.rules.image = (tokens, index, options, environment, renderer) => {
      const token = tokens[index], href = token.attrGet('src') ?? '';
      const alt = markdown.utils.escapeHtml(renderer.renderInlineAsText(token.children ?? [], options, environment));
      if (policy.allowExternalImageActions && /^https:\/\//iu.test(href)) {
        try {
          const url = new URL(href);
          if (url.username || url.password) return alt;
          return `<span class="external-image" data-external-image="${markdown.utils.escapeHtml(url.href)}" data-image-alt="${alt}"><button type="button" class="external-image-load">Load external image from ${markdown.utils.escapeHtml(url.host)}${alt ? `: ${alt}` : ''}</button><span class="external-image-status" role="status"></span></span>`;
        } catch { return alt; }
      }
      if (!policy.allowLocalImages) return alt;
      const target = parseFileLinkTarget(href);
      if (/^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/iu.test(href) && !/^[a-z]:[\\/]/iu.test(href)) return alt;
      if (!target || target.line !== undefined || !/\.(?:png|jpe?g|webp|gif)$/iu.test(target.path)) return alt;
      const path = markdown.utils.escapeHtml(target.path);
      // A button rather than an anchor remains valid when an image is itself linked.
      return `<span class="markdown-image" data-image-path="${path}"><img data-local-image-path="${path}" alt="${alt}" loading="lazy"><button type="button" class="markdown-image-open" data-file-path="${path}" aria-label="Open image: ${alt || path}">Open image</button></span>`;
    };
  }
  markdown.renderer.rules.link_open = (tokens, index, options, _environment, renderer) => {
    const token = tokens[index];
    const href = token.attrGet('href') ?? '';
    let target: MarkdownLinkTarget | undefined;
    if (/^https?:\/\//i.test(href)) {
      token.attrSet('rel', 'noopener noreferrer');
      target = { kind: 'external', href };
    } else {
      const file = parseFileLinkTarget(href);
      if (file !== undefined) {
        markFileLink(token, file);
        target = { kind: 'file', ...file };
      }
    }
    if (target !== undefined && policy !== 'browser') policy.decorateLink?.(token, target);
    return renderer.renderToken(tokens, index, options);
  };
  const barePath = /(^|[\s(])((?:\.{1,2}\/|\/|[A-Za-z]:[\\/])?(?:[\w.-]+[\\/])+[\w.-]*[\w-]|(?:\.{1,2}\/|\/)[\w.-]*[\w-])(?:(#L|:)([1-9]\d{0,8})(?:-L([1-9]\d{0,8}))?)?(?=$|[\s),;!?.])/gu;
  markdown.core.ruler.after('inline', 'local-file-paths', state => {
    for (const block of state.tokens) {
      if (block.type !== 'inline' || block.children === null) continue;
      const children: typeof block.children = [];
      let linkDepth = 0;
      for (const child of block.children) {
        if (child.type === 'link_open') linkDepth += 1;
        if (child.type === 'link_close') linkDepth -= 1;
        if (child.type !== 'text' || linkDepth > 0) {
          children.push(child);
          continue;
        }
        let offset = 0;
        barePath.lastIndex = 0;
        for (const match of child.content.matchAll(barePath)) {
          const prefix = match[1];
          const path = match[2];
          const suffix = match[3] === undefined ? '' : `${match[3]}${match[4]}${match[5] === undefined ? '' : `-L${match[5]}`}`;
          const leaf = path.split(/[\\/]/u).at(-1) ?? '';
          if (suffix === '' && !path.startsWith('/') && !path.startsWith('./') && !path.startsWith('../')
            && !/\.[A-Za-z\d][A-Za-z\d_-]{0,11}$/u.test(leaf)) continue;
          const target = parseFileLinkTarget(path + suffix);
          if (target === undefined) continue;
          const start = match.index + prefix.length;
          if (start > offset) {
            const text = new state.Token('text', '', 0);
            text.content = child.content.slice(offset, start);
            children.push(text);
          }
          const open = new state.Token('link_open', 'a', 1);
          open.attrSet('href', path + suffix);
          const label = new state.Token('text', '', 0);
          label.content = path + suffix;
          const close = new state.Token('link_close', 'a', -1);
          children.push(open, label, close);
          offset = start + path.length + suffix.length;
        }
        if (offset < child.content.length) {
          const text = new state.Token('text', '', 0);
          text.content = child.content.slice(offset);
          children.push(text);
        }
      }
      block.children = children;
    }
  });

  for (const kind of ['fence', 'code_block'] as const) {
    const original = markdown.renderer.rules[kind];
    markdown.renderer.rules[kind] = (tokens, index, options, environment, renderer) => {
      const rendered = original === undefined
        ? renderer.renderToken(tokens, index, options)
        : original(tokens, index, options, environment, renderer);
      const mermaid = kind === 'fence' && closedMermaidFence(tokens[index], environment.source ?? '');
      return `<div class="code-block${mermaid ? ' mermaid-block' : ''}"${mermaid ? ' data-mermaid-closed="true"' : ''}><button type="button" class="copy-code" aria-label="Copy code">Copy</button>${rendered}</div>`;
    };
  }

  return {
    render: source => markdown.render(source, { source }),
    // Explicit file hrefs remain useful in clipboard HTML; no live application navigation uses this output.
    portable: source => portableMarkdown.render(source),
  };
}

const browserRenderer = createMarkdownRenderer();
export const renderMarkdown = (source: string): string => browserRenderer.render(source);
export const renderPortableMarkdown = (source: string): string => browserRenderer.portable(source);
