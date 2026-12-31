import type MarkdownIt from 'markdown-it';

const inlineLimit = 4096;
const blockLimit = 16384;

// Stop at the first delimiter, even if it is the wrong one. Never search
// through another formula, a code span or a Markdown link for a better match.
function scan(src: string, from: number, end: number, close: string): number | undefined {
  for (let i = from; i < end; i++) {
    if (src[i] === '\n' && close !== '$$' && close !== '\\]') return undefined;
    if (src[i] === '`' || src.startsWith('](', i) || src.startsWith('][', i)) return undefined;
    if (src[i] === '$') {
      if (i + close.length > end || !src.startsWith(close, i) || src[i + close.length] === '$') return undefined;
      return i;
    }
    if (src[i] === '\\') {
      if (src[i + 1] === '(' || src[i + 1] === '[') return undefined;
      if (src[i + 1] === ')' || src[i + 1] === ']') return close.startsWith('\\') && i + 2 <= end ? i : undefined;
      i++;
    }
  }
  return end;
}

function dollarMath(tex: string): boolean {
  // Currency, shell expansions and prose are more common than numeric-only
  // dollar math. The explicit backslash forms do not need this heuristic.
  if (/^\s|\s$/u.test(tex) || /^[\d.,]+(?:\s*[A-Z]{3})?[-–]?$/u.test(tex)) return false;
  if (/^\{[\w:.-]+\}$|^\([a-z]{2,}(?:\s+[^)]*)?\)$|^[A-Z_][A-Z_\d]+(?:[/:].*)?$/u.test(tex)) return false;
  if (/https?:\/\//iu.test(tex)) return false;
  return !/^\w+(?:\s+\w+)+$/u.test(tex);
}

/** Recognize source before Markdown punctuation escaping; rendering TeX is a separate, optional step. */
export function installMathSyntax(md: MarkdownIt, portable: boolean): void {
  md.inline.ruler.before('escape', 'math_inline', (state, silent) => {
    const { src, pos, posMax } = state;
    if (silent || (src[pos] !== '$' && src[pos] !== '\\')) return false;
    const dollar = src[pos] === '$';
    const inLink = 'linkLevel' in state && Boolean(state.linkLevel);
    const display = src.startsWith('\\[', pos) || src.startsWith('$$', pos);
    if (dollar) {
      if (inLink || /[\w$/]/u.test(src[pos - 1] ?? '')) return false;
      if (display ? pos > 0 && src[pos - 1] !== '\n' : /\s/u.test(src[pos + 1] ?? '')) return false;
    } else if (!display && !src.startsWith('\\(', pos)) {
      return false;
    }
    const close = display ? (dollar ? '$$' : '\\]') : (dollar ? '$' : '\\)');
    const from = pos + close.length;
    const end = Math.min(posMax, from + inlineLimit + close.length);
    const match = scan(src, from, end, close);
    if (match !== undefined && match < end && match - from <= inlineLimit) {
      const tex = src.slice(from, match);
      if (display || inLink || !tex.trim() || !src.startsWith(close, match)) {
        state.pos = match + close.length;
        state.pending += src.slice(pos, state.pos);
        return true;
      }
      if (!dollar || (dollarMath(tex) && !/[\w$]/u.test(src[match + 1] ?? ''))) {
        state.pos = match + close.length;
        const token = state.push('math_inline', 'span', 0);
        token.content = src.slice(pos, state.pos);
        token.info = tex;
        return true;
      }
    }
    // A streaming suffix can contain TeX escapes and emphasis characters.
    // Do not swallow Markdown following an ambiguous price or shell variable.
    if (match === end && end === posMax && (!dollar || display || /^[a-z]?[\\^_{]/u.test(src.slice(from, from + 2)))) {
      state.pending += src.slice(pos, end);
      state.pos = end;
      return true;
    }
    if (dollar) return false;
    state.pending += src.slice(pos, from);
    state.pos = from;
    return true;
  });

  md.block.ruler.before('fence', 'math_block', (state, start, end, silent) => {
    if (state.sCount[start] - state.blkIndent >= 4) return false;
    const first = state.bMarks[start] + state.tShift[start];
    const open = state.src.slice(first, first + 2);
    if (open !== '$$' && open !== '\\[') return false;
    const close = open === '$$' ? '$$' : '\\]';
    for (let line = start; line < end; line++) {
      const until = state.eMarks[line];
      if (until - first > blockLimit + 6 || (state.sCount[line] < state.blkIndent && !state.isEmpty(line))) return false;
      const from = line === start ? first + 2 : state.bMarks[line];
      const match = scan(state.src, from, until, close);
      if (match === undefined) return false;
      if (match === until) continue;
      if (!state.src.startsWith(close, match) || state.src.slice(match + 2, until).trim()) return false;
      const raw = state.getLines(start, line + 1, state.blkIndent, false).trim();
      const tex = raw.slice(2, -2).replace(/^[ \t]*\n|\n[ \t]*$/gu, '');
      if (!tex.trim() || tex.length > blockLimit) return false;
      if (!silent) {
        state.line = line + 1;
        const token = state.push('math_block', 'div', 0);
        token.map = [start, state.line];
        token.content = raw;
        token.info = tex;
      }
      return true;
    }
    return false;
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

  // Let Markdown-it own fence indentation, nesting and marker matching. An
  // auto-closed fence has no extra line after its content for a closing marker.
  md.core.ruler.after('block', 'math_fence', state => {
    for (const token of state.tokens) {
      if (token.type !== 'fence' || token.info.trim().toLowerCase() !== 'math' || !token.map) continue;
      if (token.content.length > blockLimit + 1 || !token.content.trim() || !token.content.endsWith('\n')) continue;
      if (token.map[1] - token.map[0] !== token.content.split('\n').length + 1) continue;
      const tex = token.content.slice(0, -1);
      token.type = 'math_block';
      token.content = `${token.markup}${token.info}\n${token.content}${token.markup}`;
      token.info = tex;
    }
  });

  // Markdown-it only includes text tokens in image alt text.
  const asText = md.renderer.renderInlineAsText.bind(md.renderer);
  md.renderer.renderInlineAsText = (tokens, options, env) => {
    for (const token of tokens) if (token.type === 'math_inline') token.type = 'text';
    return asText(tokens, options, env);
  };

  const escape = md.utils.escapeHtml;
  md.renderer.rules.math_inline = md.renderer.rules.math_block = (tokens, index) => {
    const token = tokens[index];
    const raw = escape(token.content);
    const block = token.type === 'math_block';
    if (portable) return block ? `<pre>${raw}</pre>\n` : raw;
    const tag = block ? 'div' : 'span';
    const copy = block ? '<button type="button" class="copy-code" aria-label="Copy LaTeX">Copy</button>' : '';
    return `<${tag} class="math-${block ? 'block' : 'inline'}" data-math-source="${escape(token.info)}"><span class="math-content">${raw}</span>${copy}</${tag}>`;
  };
}
