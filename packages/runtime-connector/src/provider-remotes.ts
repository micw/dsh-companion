/** The mobile MVP uses only core DSH session operations, not Companion provider-settings namespaces. */
export async function mountCompanionProviderRemotes(_remote: object): Promise<() => Promise<void>> {
  return async () => {};
}
