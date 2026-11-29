import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const source = process.env.DSH_COMPANION_DSH_SOURCE;

test('the Companion preset loads every declared configuration through the target plugin schemas', {
  skip: source ? false : 'Set DSH_COMPANION_DSH_SOURCE to the built pinned target checkout',
}, async () => {
  const requireTarget = createRequire(resolve(source, 'packages/bundle/web-app/package.json'));
  const requireCompanion = createRequire(new URL('../packages/bundle/package.json', import.meta.url));
  const load = async name => import(pathToFileURL((name.startsWith('@dsh-companion/') ? requireCompanion : requireTarget).resolve(name)).href);
  const { Context } = await load('@deepseek-ai/cordis');
  const { default: Loader } = await load('@deepseek-ai/cordis-plugin-loader');
  const { entryListSchema } = await load('@deepseek-ai/cordis-plugin-include');
  const { load: yamlLoad } = await load('js-yaml');
  const text = await readFile(new URL('../packages/bundle/presets/dsh-companion.patch.yml', import.meta.url), 'utf8');
  const declaration = yamlLoad(text, { schema: entryListSchema })[0].insert[0];
  const rows = [];
  function collect(entries) {
    for (const row of entries) {
      if (row.name === 'cordis:group') collect(row.config);
      else rows.push(row);
    }
  }
  collect(declaration.config.plugins);
  const modules = new Map();
  const observed = new Map();
  for (const row of rows) {
    const module = await load(row.name);
    const plugin = module.default ?? module;
    const schema = plugin.Config;
    if (schema?.dict && row.config) {
      for (const key of Object.keys(row.config)) {
        assert.ok(Object.hasOwn(schema.dict, key), `${row.id}: obsolete or unknown configuration ${key}`);
      }
    }
    // Use the shipping Config and the real Loader evaluator, but deliberately do
    // not activate tools, providers, filesystem watchers, or runtime services.
    modules.set(row.id, { name: row.id, Config: schema, apply(_ctx, config) { observed.set(row.id, config); } });
  }
  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(resolve(source, 'packages/bundle/web-app/cordis.patch.yml')).href;
  await ctx.plugin(Loader);
  ctx.loader.internal = { version: 'v2', async import(name) {
    assert.ok(modules.has(name), `Unresolved preset plugin: ${name}`);
    return modules.get(name);
  } };
  try {
    for (const row of rows) {
      // Validate disabled optional providers too, without starting any provider.
      await ctx.loader.create({ id: row.id, name: row.id, config: row.config });
    }
    await ctx.loader.await();
    const failed = [...ctx.loader.entries()].filter(entry => entry.fiber === undefined).map(entry => entry.options.id);
    assert.deepEqual(failed, []);
    assert.equal(observed.size, rows.length);
    assert.equal(observed.get('tool-subagent').modelSelection, true);
    assert.equal(observed.get('tool-subagent').modelDiscovery, true);
    assert.equal(observed.get('tool-subagent-control').interrupt, true);
    assert.equal(observed.get('tool-fs').applyPatch, false);
    assert.equal(observed.get('tool-ralph').subagentProvider, 'spawn');
    assert.match(observed.get('skill-filesystem').customSkillDirs[0], /agent-preset[/\\]skills$/u);
  } finally {
    await ctx.fiber.dispose();
  }
});
