import { setTimeout as delay } from 'node:timers/promises';

/** A family save can settle before the model catalog publishes the new adapter. */
export async function awaitSmokeRoute(graph, client, selection) {
  const deadline = Date.now() + 10_000;
  do {
    const catalog = await graph.remote.models.catalog();
    if (!catalog.ok) throw new Error('Model catalog read failed during isolated setup');
    const group = catalog.value.groups.find(entry => entry.id === selection.provider);
    if (catalog.value.routableProviders.includes(selection.provider)
      && group?.models.some(model => model.id === selection.model)) {
      await client.refreshModelCatalog();
      return;
    }
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('The isolated provider never advertised the expected routable model');
}
