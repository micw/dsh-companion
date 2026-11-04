/** Registers the scoped offline worker for the installed PWA shell. */
export async function configureDeployment(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  await navigator.serviceWorker.register('./sw.js', { scope: './' });
}
