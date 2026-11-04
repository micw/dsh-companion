export interface ConnectorConfig { url: string; token: string; runtimeId: string; name: string }
export interface ConnectorAdapter {
  execute(clientId: string, operation: string, payload: unknown): Promise<unknown>;
  closeClient(clientId: string): void;
  dispose(): Promise<void>;
}
export type ConnectorEmit = (clientId: string, channelId: string, event: { type: string; args: unknown[] }) => void;
export declare function connectorConfig(input: { gatewayUrl: string; token: string; runtimeId: string; name: string }): ConnectorConfig;
export declare function createAdapter(options: { origin: string; cookie: string; clientModule: string; emit: ConnectorEmit }): ConnectorAdapter;
export declare function startConnector(config: ConnectorConfig, factory: (emit: ConnectorEmit) => Promise<ConnectorAdapter>, onStatus?: (state: 'connecting' | 'connected' | 'retrying') => void): { stop(): Promise<void> };
export declare function exchangeLaunchUrl(launchUrl: string, origin: string, signal?: AbortSignal): Promise<string>;
