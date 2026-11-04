import { createMarkdownRenderer } from '@dsh-companion/chat-ui/markdown';
export { parseFileLinkTarget } from '@dsh-companion/chat-ui/markdown';
export type { FileLinkTarget } from '@dsh-companion/chat-ui/markdown';

const renderer = createMarkdownRenderer({
  decorateLink(token, target) {
    if (target.kind === 'external') {
      token.attrSet('href', '#');
      token.attrSet('class', 'dsh-external-link');
      token.attrSet('data-external-href', target.href);
      // External navigation belongs to the extension host, not the Webview.
      token.attrs = token.attrs?.filter(([name]) => name !== 'rel') ?? null;
      token.attrSet('data-vscode-context', JSON.stringify({
        webviewSection: 'dshCompanionLink', dshCompanionLinkKind: 'external', dshCompanionLinkTarget: target.href,
      }));
      if (token.attrGet('title') === null) token.attrSet('title', target.href);
    } else {
      // Preserve the Webview's historical attribute order for generated-HTML consumers.
      const title = token.attrGet('title');
      token.attrs = token.attrs?.filter(([name]) => name !== 'title') ?? null;
      token.attrSet('data-vscode-context', JSON.stringify({
        webviewSection: 'dshCompanionLink', dshCompanionLinkKind: 'file',
        dshCompanionLinkTarget: target.path,
        ...(target.line === undefined ? {} : { dshCompanionLinkLine: target.line }),
        ...(target.endLine === undefined ? {} : { dshCompanionLinkEndLine: target.endLine }),
      }));
      if (title !== null) token.attrSet('title', title);
    }
  },
});

/** Render safe Markdown with extension-host link actions. */
export const renderMarkdown = (source: string): string => renderer.render(source);
/** Render safe clipboard HTML without application controls or host metadata. */
export const renderPortableMarkdown = (source: string): string => renderer.portable(source);
