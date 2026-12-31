import { build, transform } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** One local, lazy payload per host. Font buffers need neither network access nor a broader CSP. */
export async function buildMath(outfile, format) {
  const dist = new URL('./node_modules/katex/dist/', import.meta.url);
  const license = await readFile(new URL('../LICENSE', dist), 'utf8');
  const css = await readFile(new URL('katex.css', dist), 'utf8');
  const imports = ["import katex from 'katex';"];
  const faces = [];
  const rules = css.replace(/@font-face\s*\{([^{}]+)\}/gu, (_, body) => {
    const family = /font-family:\s*"(KaTeX_\w+)"/u.exec(body)?.[1];
    const file = /url\(fonts\/(KaTeX_[\w-]+\.woff2)\)/u.exec(body)?.[1];
    const weight = /font-weight:\s*(bold|normal);/u.exec(body)?.[1];
    const style = /font-style:\s*(italic|normal);/u.exec(body)?.[1];
    if (!family || !file || !weight || !style) throw new Error('Unrecognized KaTeX font rule');
    const id = `font${faces.length}`;
    imports.push(`import ${id} from 'katex/dist/fonts/${file}';`);
    faces.push(`document.fonts.add(new FontFace('${family}', ${id}, {weight:'${weight}',style:'${style}'}));`);
    return '';
  });
  if (!faces.length || /@font-face|@import|url\(/iu.test(rules)) throw new Error('Unexpected KaTeX stylesheet dependency');
  const { code } = await transform(rules, { loader: 'css', minify: true });
  const contents = `${imports.join('\n')}
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(${JSON.stringify(code)});
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    ${faces.join('\n')}
    export default katex;`;
  await build({ stdin: { contents, resolveDir: fileURLToPath(new URL('.', import.meta.url)) },
    bundle: true, minify: true, platform: 'browser', target: 'es2022', format, outfile: fileURLToPath(outfile),
    ...(format === 'iife' ? { globalName: 'dshCompanionMath' } : {}),
    banner: { js: `/*! KaTeX\n${license}*/` }, loader: { '.woff2': 'binary' } });
}
