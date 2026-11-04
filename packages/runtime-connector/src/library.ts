/** Platform-neutral canonical DSH client integration used by the runtime-owned Remote Access service. */
export { createAdapter } from './adapter';
export { connectorConfig, startConnector } from './transport.mjs';
export { exchangeLaunchUrl } from '../../../vscode/src/dshClient';
