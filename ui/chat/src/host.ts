export type ApprovalOutcome = 'allowed-once' | 'rejected';
export type FullAccessApprovalStatus = 'accepted' | 'cancelled' | 'unavailable' | 'permission-failed' | 'permission-changed-approval-unavailable' | 'permission-state-unknown';
export interface MarkdownImage { readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; readonly data: string }
export interface TranscriptHost {
    loadMarkdownImage?(path: string): Promise<MarkdownImage>;
    canApproveWithFullAccess?(): boolean;
    approveWithFullAccess?(token: string): Promise<{ status: FullAccessApprovalStatus }>;
    loadImage?(image: unknown, element: HTMLImageElement): void;
    forkAt?(seq: number): void;
    canFork?(): boolean;
    openExternal?(url: string): Promise<unknown>;
    openFile?(path: string, line?: number, endLine?: number): Promise<unknown>;
    copy?(text: string): Promise<unknown>;
    copyHtml?(html: string, plain: string): Promise<unknown>;
    answerApproval?(token: string, outcome: ApprovalOutcome): Promise<boolean | {
        accepted: boolean;
    }>;
}
/** Safe approval subject projection: deliberately excludes content and replacement bodies. */
export function approvalOperation(tool: string, detail?: string) {
    const actions = { write: 'Write file (write)', edit: 'Edit file (edit)', bash: 'Run Bash command (bash)', pwsh: 'Run PowerShell command (pwsh)' } as Record<string, string>;
    const action = Object.hasOwn(actions, tool) ? actions[tool] : tool;
    let args: Record<string, unknown> = {};
    try {
        const v: unknown = JSON.parse(detail ?? '{}');
        if (v && typeof v === 'object' && !Array.isArray(v))
            args = v as Record<string, unknown>;
    }
    catch { /* No inferred operation from malformed arguments. */ }
    const target = ['write', 'edit'].includes(tool) ? args.file_path : ['bash', 'pwsh'].includes(tool) ? args.command : undefined;
    const access = args.sandbox_permissions === 'workspace-write' ? 'Workspace write for this call' : args.sandbox_permissions === 'danger-full-access' ? 'Full access for this call' : undefined;
    return { action, ...(typeof target === 'string' && target ? { target } : {}), ...(access ? { access } : {}) };
}
