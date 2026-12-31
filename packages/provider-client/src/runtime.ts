/** Platform-neutral mount of Companion provider Remote contributions. */

import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import preferencesRemote from '@dsh-companion/model-preferences/remote'
import accountRemote from '@dsh-companion/provider-account/remote'
import catalogRemote from '@dsh-companion/provider-catalog/remote'
import sessionDiscoveryRemote from '@dsh-companion/session-discovery/remote'
import sessionTitleRemote from '@dsh-companion/session-title/remote'
import imageRemote from '@dsh-companion/image-generation/remote'
import searchRemote from '@dsh-companion/web-search/remote'
import remoteAccessRemote from '@dsh-companion/remote-access/remote'

/** Mount provider, search, and session-title namespaces with atomic rollback on failure. */
export async function mountCompanionProviderRemotes(
  remote: TypertClientRemote,
): Promise<() => Promise<void>> {
  const disposers: Array<() => Promise<void>> = []
  try {
    for (const contribution of [catalogRemote, accountRemote, preferencesRemote, sessionTitleRemote, sessionDiscoveryRemote, searchRemote, remoteAccessRemote, imageRemote]) {
      disposers.push(await remote.$mount(contribution))
    }
  } catch (error: unknown) {
    for (const dispose of disposers.reverse()) await dispose()
    throw error
  }
  return async () => {
    for (const dispose of disposers.reverse()) await dispose()
  }
}
