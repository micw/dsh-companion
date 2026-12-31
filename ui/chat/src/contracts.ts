export type Role = 'user' | 'assistant' | 'error';
export type ProcessOperation = {
    type: 'turn-start' | 'turn-end' | 'turn-incomplete' | 'turn-summary';
    turn: number;
    time?: number;
    reason?: string;
    summary?: Record<string, unknown>;
} | {
    type: 'reasoning';
    turn: number;
    id: string;
    text: string;
    append: boolean;
} | {
    type: 'tool-call';
    turn: number;
    callId: string;
    name: string;
    detail: string;
    summary?: string;
} | {
    type: 'tool-result';
    turn: number;
    callId: string;
    detail: string;
    isError: boolean;
} | {
    type: 'context' | 'retry' | 'status';
    turn: number;
    id: string;
    [key: string]: unknown;
} | {
    type: 'approval-asked';
    turn: number;
    id: string;
    toolName: string;
    callId?: string;
    reason?: string;
} | {
    type: 'approval-decided';
    turn: number;
    id: string;
    outcome: string;
} | {
    type: 'approval-pending';
    turn: number;
    token: string;
    toolName: string;
    callId?: string;
    reason?: string;
    state: 'answerable' | 'settling' | 'closed';
};
export type TranscriptOperation = {
    type: 'reset' | 'historyPrependStart' | 'historyPrependEnd' | 'assistantAbandoned';
} | {
    type: 'history' | 'userCommitted';
    role: Role;
    text: string;
    time?: number;
    turn?: number;
    step?: number;
    images?: unknown[];
    messageId?: string;
} | {
    type: 'assistantStart';
    turn?: number;
    step?: number;
} | {
    type: 'assistantDelta' | 'assistantSnapshot' | 'approvalAnswerUnavailable' | 'status';
    text: string;
} | {
    type: 'assistantTime';
    time: number;
} | {
    type: 'running' | 'historyState' | 'compacting';
    value: boolean;
} | {
    type: 'process';
    event: ProcessOperation;
} | {
    type: 'queue';
    items: Record<string, unknown>[];
} | {
    type: 'compaction';
    event: Record<string, unknown>;
};
export const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown) => typeof v === 'string';
const integer = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
type CostCoverage = {
    coverage?: { accountedTurns: number; partiallyAccountedTurns?: number; unaccountedTurns: number };
    callCoverage?: { accountedCalls: number; unaccountedCalls: number };
};
const costCount = (value: unknown): value is number => integer(value) && !Object.is(value, -0);
/** Never silently downgrade malformed partial coverage to a complete total. */
export function validCostCoverage(cost: Record<string, unknown>): cost is Record<string, unknown> & CostCoverage {
    const { coverage, callCoverage } = cost;
    if (callCoverage !== undefined) {
        return coverage === undefined && record(callCoverage) && Object.keys(callCoverage).length === 2
            && costCount(callCoverage.accountedCalls) && costCount(callCoverage.unaccountedCalls)
            && callCoverage.accountedCalls > 0 && callCoverage.unaccountedCalls > 0;
    }
    return coverage === undefined || (record(coverage)
        && Object.keys(coverage).every(key => ['accountedTurns', 'partiallyAccountedTurns', 'unaccountedTurns'].includes(key))
        && costCount(coverage.accountedTurns) && costCount(coverage.unaccountedTurns)
        && (coverage.partiallyAccountedTurns === undefined || costCount(coverage.partiallyAccountedTurns)));
}
/** Unknown extensions are ignored; malformed recognized operations throw at the boundary. */
export function decodeTranscriptEvent(value: unknown): TranscriptOperation | undefined {
    if (!record(value) || !string(value.type) || !Array.isArray(value.args))
        throw new Error('Invalid session event');
    const type = value.type as string, a = value.args;
    const require = (ok: unknown) => {
        if (!ok)
            throw new Error(`Invalid ${type} event`);
    };
    switch (type) {
        case 'reset':
        case 'historyPrependStart':
        case 'historyPrependEnd':
        case 'assistantAbandoned': return { type };
        case 'history':
        case 'userCommitted': {
            const role = type === 'history' ? a[0] : 'user';
            require(['user', 'assistant', 'error'].includes(role) && string(a[1]));
            for (const i of [2, 3, 4])
                require(a[i] === undefined || (i === 2 ? Number.isFinite(a[i]) : integer(a[i])));
            require(a[5] === undefined || (Array.isArray(a[5]) && a[5].length <= 32 && a[5].every((image: unknown) => record(image) && string(image.attachmentId) && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mediaType as string) && integer(image.bytes) && integer(image.width) && integer(image.height) && (image.width as number) > 0 && (image.height as number) > 0)));
            require(a[6] === undefined || (string(a[6]) && a[6].length > 0));
            return { type, role, text: a[1], time: a[2], turn: a[3], step: a[4], images: a[5], messageId: a[6] };
        }
        case 'assistantStart':
            require(a.every((v: unknown) => v === undefined || integer(v)));
            return { type, turn: a[0], step: a[1] };
        case 'assistantDelta':
        case 'assistantSnapshot':
        case 'approvalAnswerUnavailable':
        case 'status':
            require(string(a[0]));
            return { type, text: a[0] };
        case 'assistantTime':
            require(Number.isFinite(a[0]));
            return { type, time: a[0] };
        case 'running':
        case 'historyState':
        case 'compacting':
            require(typeof a[0] === 'boolean');
            return { type, value: a[0] };
        case 'queue':
            require(Array.isArray(a[0]) && a[0].every(record));
            return { type, items: a[0] };
        case 'compaction':
            require(record(a[0]) && ['start', 'summary', 'end', 'interrupted'].includes(a[0].type as string) && string(a[0].id));
            return { type, event: a[0] };
        case 'process': {
            const e = a[0];
            require(record(e) && string(e.type));
            const known = ['turn-start', 'turn-end', 'turn-incomplete', 'turn-summary', 'reasoning', 'tool-call', 'tool-result', 'context', 'retry', 'status', 'approval-asked', 'approval-decided', 'approval-pending'];
            if (!known.includes(e.type))
                return undefined;
            require(integer(e.turn) && e.turn > 0);
            if (['reasoning', 'context', 'retry', 'status', 'approval-asked', 'approval-decided'].includes(e.type))
                require(string(e.id) && e.id.length > 0);
            if (e.type === 'reasoning')
                require(string(e.text) && typeof e.append === 'boolean');
            if (['tool-call', 'tool-result'].includes(e.type))
                require(string(e.callId) && string(e.detail));
            if (e.type === 'tool-call')
                require(string(e.name));
            if (e.type === 'tool-result')
                require(typeof e.isError === 'boolean');
            if (e.type === 'context')
                require(string(e.label) && string(e.detail));
            if (e.type === 'retry')
                require((e.maxRetries === undefined || (integer(e.maxRetries) && e.maxRetries >= e.retry)) && integer(e.step) && integer(e.retry) && e.retry > 0 && ['waiting', 'started'].includes(e.state) && (e.state !== 'waiting' || (Number.isFinite(e.delayMs) && e.delayMs >= 0 && string(e.failure))));
            if (e.type === 'status')
                require(integer(e.step) && e.kind === 'reasoning-token-progress' && ['reported', 'estimated'].includes(e.basis) && (integer(e.totalTokens) || integer(e.deltaTokens)));
            if (['approval-asked', 'approval-pending'].includes(e.type))
                require(string(e.toolName) && (e.callId === undefined || string(e.callId)) && (e.reason === undefined || string(e.reason)));
            if (e.type === 'approval-decided')
                require(['allowed-once', 'rejected', 'cancelled', 'unavailable'].includes(e.outcome));
            if (e.type === 'approval-pending')
                require(string(e.token) && e.token.length > 0 && ['answerable', 'settling', 'closed'].includes(e.state));
            if (e.type === 'turn-start' || e.type === 'turn-end')
                require(Number.isFinite(e.time));
            if (e.type === 'turn-summary') {
                require(record(e.summary));
                const s = e.summary;
                for (const key of ['completedAt', 'runMs', 'ttftMs', 'tokensPerSecond'])
                    require(s[key] === undefined || (typeof s[key] === 'number' && Number.isFinite(s[key]) && s[key] >= 0));
                require(s.reason === undefined || string(s.reason));
                if (s.usage !== undefined) {
                    require(record(s.usage));
                    for (const [key, v] of Object.entries(s.usage))
                        require(key === 'routes' ? (Array.isArray(v) && v.every(string)) : integer(v));
                }
                if (s.cost !== undefined) {
                    require(record(s.cost));
                    for (const key of ['totals', 'breakdown', 'details'])
                        if (s.cost[key] !== undefined) {
                            require(Array.isArray(s.cost[key]));
                            for (const item of s.cost[key]) {
                                require(record(item) && string(item.currency) && typeof item.nanos === 'number' && Number.isFinite(item.nanos));
                                for (const field of ['routes', 'sources', 'tariffVersions'])
                                    require(item[field] === undefined || (Array.isArray(item[field]) && item[field].every(string)));
                                require(item.components === undefined || record(item.components));
                            }
                        }
                    require(validCostCoverage(s.cost));
                }
            }
            return { type, event: e as ProcessOperation };
        }
        default: return undefined;
    }
}
