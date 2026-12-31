export interface HandoverRequest {
  transactionId: string
  sourceDeploymentId: string
  targetDeploymentId: string
  targetDirectory: string
}
export type State = 'absent' | 'preparing' | 'prepared' | 'aborted' | 'committing' | 'committed' | 'failed'
export interface HandoverResult {
  transactionId: string
  sourceDeploymentId: string
  targetDeploymentId: string
  state: State
  checkpointCount: number
}
