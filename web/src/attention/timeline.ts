import { MESSAGE_INTRO } from './claudeReplies';
import { shorten, withoutMarkdown } from './text';
import { StepKind } from './types';

/** One entry in a session's history, in the order it happened. */
export interface Step {
    id: string;
    kind: StepKind;
    at: number;
    text: string;
    toolName?: string;
    input?: string;
    output?: string;
    status?: 'running' | 'done' | 'failed';
    endedAt?: number;
    fromSubagent?: boolean;
    /** Raised on every change, so a client can ask for "everything since". */
    revision: number;
}

type Fields = Record<string, any>;

const MAX_TEXT_LENGTH = 20_000;
const MAX_TOOL_DATA_LENGTH = 6_000;

const cut = (value: unknown, maxLength: number): string => {
    const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value, null, 2);
    return text.length > maxLength ? `${text.slice(0, maxLength)}\n… cut, ${text.length - maxLength} more characters` : text;
};

const toTime = (value: unknown): number => {
    const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
    return Number.isFinite(time) ? time : 0;
};

export class TimelineBuilder {
    private steps = new Map<string, Step>();
    private nextId = 0;
    revision = 0;
    /** Reasoning blocks that exist but are stored encrypted. */
    encryptedReasoning = 0;
    droppedSteps = 0;

    constructor(private readonly maxSteps: number) {}

    add(step: Omit<Step, 'id' | 'revision'> & { id?: string }): Step {
        const id = step.id ?? `step-${this.nextId++}`;
        const stored: Step = { ...this.steps.get(id), ...step, id, text: cut(step.text, MAX_TEXT_LENGTH), revision: ++this.revision };
        this.steps.set(id, stored);
        if (this.steps.size > this.maxSteps) {
            this.steps.delete(this.steps.keys().next().value as string);
            this.droppedSteps += 1;
        }
        return stored;
    }

    addText(kind: StepKind, text: unknown, at: number, extra: Partial<Step> = {}): void {
        if (typeof text !== 'string' || !text.trim()) { return; }
        this.add({ ...extra, kind, text: text.trim(), at });
    }

    startTool(id: string, toolName: string, input: unknown, at: number, extra: Partial<Step> = {}): void {
        this.add({ ...extra, id: `tool-${id}`, kind: 'tool', at, toolName, text: extra.text || describeToolCall(input), input: cut(input, MAX_TOOL_DATA_LENGTH), status: 'running' });
    }

    /** Returns false when the call itself is not in this timeline. */
    finishTool(id: string, output: unknown, succeeded: boolean, at: number): boolean {
        const step = this.steps.get(`tool-${id}`);
        if (!step) { return false; }
        Object.assign(step, { output: cut(output, MAX_TOOL_DATA_LENGTH), status: succeeded ? 'done' : 'failed', endedAt: at, revision: ++this.revision });
        return true;
    }

    resolve(id: string): void {
        const step = this.steps.get(id);
        if (step) { Object.assign(step, { status: 'done', revision: ++this.revision }); }
    }

    hasRecentThinking(text: string): boolean {
        return [...this.steps.values()].slice(-10).some(step => step.kind === 'thinking' && step.text === text.trim());
    }

    all(): Step[] {
        return [...this.steps.values()];
    }

    latest(): { kind: StepKind; text: string; at: number } | undefined {
        const step = this.all().at(-1);
        if (!step) { return undefined; }
        const text = step.kind === 'tool' ? [step.toolName, step.text].filter(Boolean).join(': ') : withoutMarkdown(step.text.slice(0, 1000));
        return { kind: step.kind, text: shorten(text, 160), at: step.endedAt ?? step.at };
    }
}

/** The one argument that says what a call is about. */
export function describeToolCall(input: unknown): string {
    if (typeof input === 'string') { return shorten(input, 200); }
    if (!input || typeof input !== 'object') { return ''; }
    const fields = input as Fields;
    const names = ['command', 'CommandLine', 'toolSummary', 'file_path', 'path', 'AbsolutePath', 'TargetFile', 'query', 'Query', 'pattern', 'url', 'question', 'description', 'intent', 'prompt'];
    const name = names.find(candidate => typeof fields[candidate] === 'string' && fields[candidate].trim());
    return name ? shorten(unquote(fields[name]), 200) : '';
}

/** Antigravity stores tool arguments as JSON inside a string. */
function unquote(value: string): string {
    if (!/^".*"$/s.test(value)) { return value; }
    try {
        const parsed: unknown = JSON.parse(value);
        return typeof parsed === 'string' ? parsed : value;
    } catch {
        return value;
    }
}

/** Adds one line of Copilot's `events.jsonl`. */
export function applyCopilotEvent(timeline: TimelineBuilder, event: Fields): void {
    const data: Fields = event.data ?? {};
    const at = toTime(event.timestamp);
    const extra = event.agentId || data.parentToolCallId ? { fromSubagent: true } : {};
    const addThinking = (text: unknown): void => {
        // The same reasoning can be stored on its own and again with the message it led to.
        if (typeof text === 'string' && !timeline.hasRecentThinking(text)) { timeline.addText('thinking', text, at, extra); }
    };
    switch (event.type) {
        case 'user.message':
            if (!data.source) { timeline.addText('user', data.content, at, extra); }
            return;
        case 'assistant.reasoning':
            addThinking(data.content);
            return;
        case 'assistant.message':
            if (data.reasoningText) { addThinking(data.reasoningText); }
            else if (data.reasoningOpaque || data.encryptedContent) { timeline.encryptedReasoning += 1; }
            timeline.addText('message', data.content, at, extra);
            return;
        case 'tool.execution_start':
            timeline.startTool(String(data.toolCallId), String(data.toolName ?? 'tool'), data.arguments, at, extra);
            return;
        case 'tool.execution_complete':
            timeline.finishTool(String(data.toolCallId), data.result?.detailedContent ?? data.result?.content ?? data.error?.message, data.success !== false, at);
            return;
        case 'permission.requested':
            timeline.add({ id: `approval-${data.requestId}`, kind: 'approval', at, text: describeToolCall({
                command: data.permissionRequest?.fullCommandText,
                path: data.permissionRequest?.fileName ?? data.permissionRequest?.path,
                url: data.permissionRequest?.url,
                description: data.permissionRequest?.toolTitle ?? data.permissionRequest?.toolName ?? data.permissionRequest?.intention,
            }), status: 'running', ...extra });
            return;
        case 'permission.completed':
            timeline.resolve(`approval-${data.requestId}`);
            return;
        case 'session.error':
            timeline.addText('error', data.message, at);
            return;
    }
}

export function antigravityUserText(content: unknown): string {
    if (typeof content !== 'string') { return ''; }
    return (/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content)?.[1] ?? content).trim();
}

/**
 * Adds lines of Antigravity's `transcript.jsonl`. Results carry no call id, so they are matched to
 * open calls in order.
 */
export function createAntigravityReader(timeline: TimelineBuilder): (entry: Fields) => void {
    const openCalls: string[] = [];
    const finishedBy = new Map<number, string>();
    return entry => {
        const at = toTime(entry.created_at);
        const index = Number(entry.step_index);
        if (entry.type === 'USER_INPUT') {
            openCalls.length = 0;
            timeline.addText('user', antigravityUserText(entry.content), at, { id: `user-${index}` });
        } else if (entry.source === 'SYSTEM' || entry.type === 'CONVERSATION_HISTORY') {
            return;
        } else if (entry.type === 'PLANNER_RESPONSE') {
            // The model only continues when its calls are done, so a missing result will not come any more.
            openCalls.splice(0).forEach(id => timeline.finishTool(id, undefined, true, at));
            timeline.addText('thinking', entry.thinking, at, { id: `thinking-${index}` });
            timeline.addText('message', entry.content, at, { id: `message-${index}` });
            (Array.isArray(entry.tool_calls) ? entry.tool_calls : []).forEach((call: Fields, position: number) => {
                const id = `${index}-${position}`;
                timeline.startTool(id, String(call?.name ?? 'tool'), call?.args, at);
                openCalls.push(id);
            });
        } else if (typeof entry.type === 'string') {
            let id = finishedBy.get(index) ?? openCalls.shift();
            if (!id) {
                id = `result-${index}`;
                timeline.startTool(id, entry.type.toLowerCase(), undefined, at);
            }
            finishedBy.set(index, id);
            timeline.finishTool(id, entry.content, !/ERROR|FAIL|CANCEL/i.test(String(entry.status ?? '')), at);
        }
    };
}

function messageFromFeed(content: unknown): string {
    if (typeof content !== 'string' || !content.startsWith('<task-notification>')) { return ''; }
    const [, message = ''] = content.split(MESSAGE_INTRO);
    return message.replace(/<\/system-reminder>\s*$/, '').trim();
}

/** What the person typed. Empty for tool results, hook output, commands and other generated entries. */
export function claudeUserText(entry: Fields): string {
    // A message sent while Claude is working is stored as an attachment.
    const sentMidTurn = entry.type === 'attachment' && entry.attachment?.type === 'queued_command';
    const fromFeed = messageFromFeed(sentMidTurn ? entry.attachment.prompt : entry.type === 'user' ? entry.message?.content : '');
    if (fromFeed) { return fromFeed; }
    const { isMeta, isCompactSummary, origin } = sentMidTurn ? entry.attachment : entry;
    const content = sentMidTurn ? entry.attachment.prompt : entry.message?.content;
    if ((entry.type !== 'user' && !sentMidTurn) || isMeta || isCompactSummary || (origin?.kind && origin.kind !== 'human')) { return ''; }
    const text: string = typeof content === 'string' ? content
        : Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : '';
    const typed = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    return /^<(command-name|command-message|local-command-|bash-|task-notification)/.test(typed) ? '' : typed;
}

/** Adds one line of a Claude Code transcript. */
export function applyClaudeEntry(timeline: TimelineBuilder, entry: Fields): void {
    const at = toTime(entry.timestamp);
    const extra = entry.isSidechain ? { fromSubagent: true } : {};
    const blocks: Fields[] = Array.isArray(entry.message?.content) ? entry.message.content : [];
    timeline.addText('user', claudeUserText(entry), at, extra);
    if (entry.type === 'user') {
        for (const block of blocks.filter(candidate => candidate?.type === 'tool_result')) {
            const output = Array.isArray(block.content)
                ? block.content.map((part: Fields) => part?.type === 'text' ? part.text : `[${part?.type}]`).join('\n')
                : block.content;
            timeline.finishTool(String(block.tool_use_id), output, block.is_error !== true, at);
        }
    } else if (entry.type === 'assistant') {
        for (const block of blocks) {
            if (block?.type === 'text') { timeline.addText('message', block.text, at, extra); }
            // Shell calls carry a short description, which is easier to follow than the command.
            if (block?.type === 'tool_use') { timeline.startTool(String(block.id), String(block.name), block.input, at, { ...extra, text: shorten(block.input?.description, 200) }); }
            if (block?.type === 'thinking' && block.thinking?.trim()) { timeline.addText('thinking', block.thinking, at, extra); }
            else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') { timeline.encryptedReasoning += 1; }
        }
    }
}
