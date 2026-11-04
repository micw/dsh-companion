import { UpdateController, type UpdateOptions } from './updates';

export type { UpdateOptions } from './updates';

/** Registers the scoped offline worker and starts explicit, draft-safe update checks. */
export async function configureDeployment(options: UpdateOptions = {}): Promise<void> {
  if (!('serviceWorker' in navigator) && !options.version) return;
  const updates = new UpdateController(options);
  let registration: ServiceWorkerRegistration | undefined;
  try {
    if ('serviceWorker' in navigator) {
      registration = await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
    }
  } catch {
    try { options.status?.('Unable to configure offline updates. Online update checks remain available.'); } catch { /* Optional UI callback. */ }
  }
  await updates.start(registration);
}
