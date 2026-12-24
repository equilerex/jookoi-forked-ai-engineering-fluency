import * as crypto from 'crypto';
import { describeInput } from './text';
import { SessionSnapshot } from './types';

/**
 * Answers and messages from the feed to Claude Code, through its documented hooks
 * (https://code.claude.com/docs/en/hooks). Each hook call stays open until the person reacts here, or until
 * the session has moved on because they reacted in the session itself. Claude Code does not report the latter.
 */

type Fields = Record<string, any>;

export interface Question {
    question: string;
    header?: string;
    options: Array<{ label: string; description?: string }>;
    multiSelect?: boolean;
}

export interface ReplyRequest {
    id: string;
    kind: 'question' | 'plan' | 'permission';
    toolName: string;
    /** The full command, plan or tool input, so nothing is approved unseen. */
    detail: string;
    questions?: Question[];
    /** Rules that "always allow" would save. */
    alwaysAllow?: string[];
}

export interface ReplyOptions {
    request?: ReplyRequest;
    /** `now` wakes the session, `after-turn` keeps the message until it finishes. */
    message?: 'now' | 'after-turn';
    queuedMessage?: string;
}

export interface Answer {
    choice: 'answer' | 'allow' | 'always' | 'deny';
    answers?: Record<string, string>;
    message?: string;
}

interface OpenRequest { sessionId: string; receivedAt: number; wasSeenWaiting: boolean; view: ReplyRequest; input: Fields; rules: Fields[]; resolve: (output?: object) => void }
interface MessageWaiter { wasSeenIdle: boolean; missingSince?: number; resolve: (message?: string) => void }

/** Time the status file gets to catch up with a hook call. */
const SETTLE_MS = 10_000;
const MISSING_SESSION_MS = 60_000;
export const MESSAGE_INTRO = 'The user typed this message to you in their attention feed. Treat it as their next message:';

const decision = (value: object): object => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: value } });

export class ClaudeReplies {
    private requests = new Map<string, OpenRequest>();
    private waiters = new Map<string, MessageWaiter>();
    private messages = new Map<string, string>();
    /** Sessions answered since the last look at their status. */
    private justAnswered = new Set<string>();

    /** Resolves with the hook output, or with nothing when the question was settled elsewhere. */
    ask(payload: Fields, now: number, onClose: (cancel: () => void) => void): Promise<object | undefined> {
        const input: Fields = payload.tool_input ?? {};
        const toolName = String(payload.tool_name ?? '');
        const suggestions: Fields[] = Array.isArray(payload.permission_suggestions) ? payload.permission_suggestions : [];
        // Other suggestions change the permission mode, which is a bigger step than this one answer.
        const rules = suggestions.filter(entry => entry?.type === 'addRules' && entry.behavior === 'allow' && Array.isArray(entry.rules));
        const isQuestion = toolName === 'AskUserQuestion' && Array.isArray(input.questions);
        const isPlan = toolName === 'ExitPlanMode';
        const id = crypto.randomUUID();
        return new Promise(resolve => {
            const settle = (output?: object): void => {
                this.requests.delete(id);
                resolve(output);
            };
            this.requests.set(id, {
                sessionId: String(payload.session_id), receivedAt: now, wasSeenWaiting: false, input, rules, resolve: settle,
                view: {
                    id, toolName,
                    kind: isQuestion ? 'question' : isPlan ? 'plan' : 'permission',
                    detail: isQuestion ? '' : isPlan && typeof input.plan === 'string' ? input.plan : describeInput(input),
                    questions: isQuestion ? input.questions : undefined,
                    alwaysAllow: !isPlan && rules.length > 0
                        ? rules.flatMap(entry => entry.rules.map((rule: Fields) => rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : String(rule.toolName)))
                        : undefined,
                },
            });
            onClose(() => settle());
        });
    }

    /** Returns false when the request is gone, for example because it was answered in the session. */
    answer(id: string, { choice, answers, message }: Answer): boolean {
        const request = this.requests.get(id);
        if (!request) { return false; }
        const { input, rules, view } = request;
        let output: object;
        if (choice === 'deny') {
            const reason = message?.trim();
            output = { behavior: 'deny', message: reason ? `The user declined this in their attention feed and wrote to you: ${reason}` : 'The user declined this in their attention feed.' };
        } else if (view.kind === 'question') {
            const isComplete = view.questions!.every(({ question }) => typeof answers?.[question] === 'string' && answers[question].trim());
            if (!isComplete) { throw new TypeError('Every question needs an answer'); }
            output = { behavior: 'allow', updatedInput: { ...input, answers: Object.fromEntries(view.questions!.map(({ question }) => [question, answers![question].trim()])) } };
        } else if (choice === 'allow' || (choice === 'always' && view.alwaysAllow)) {
            output = {
                behavior: 'allow',
                ...(view.kind === 'plan' ? { updatedInput: input } : {}),
                ...(choice === 'always' ? { updatedPermissions: rules } : {}),
            };
        } else {
            throw new TypeError('This answer does not fit the request');
        }
        this.justAnswered.add(request.sessionId);
        request.resolve(decision(output));
        return true;
    }

    /** Resolves with the next message for a session that finished its turn. */
    waitForMessage(sessionId: string, onClose: (cancel: () => void) => void): Promise<string | undefined> {
        this.waiters.get(sessionId)?.resolve();
        return new Promise(resolve => {
            const waiter: MessageWaiter = {
                wasSeenIdle: false,
                resolve: message => {
                    if (this.waiters.get(sessionId) === waiter) { this.waiters.delete(sessionId); }
                    resolve(message);
                },
            };
            this.waiters.set(sessionId, waiter);
            onClose(() => waiter.resolve());
            this.deliver(sessionId);
        });
    }

    send(sessionId: string, text: string): void {
        this.messages.set(sessionId, [this.messages.get(sessionId), text.trim()].filter(Boolean).join('\n\n'));
        this.deliver(sessionId);
    }

    private deliver(sessionId: string): void {
        const waiter = this.waiters.get(sessionId);
        const message = this.messages.get(sessionId);
        if (!waiter || !message) { return; }
        this.messages.delete(sessionId);
        waiter.resolve(`${MESSAGE_INTRO}\n\n${message}`);
    }

    /** Lets go of everything the sessions no longer wait for. */
    update(sessions: SessionSnapshot[], now: number): void {
        this.justAnswered.clear();
        const statuses = new Map(sessions.map(session => [session.sessionId, session.liveStatus]));
        for (const request of [...this.requests.values()]) {
            if (statuses.get(request.sessionId) === 'waiting') {
                request.wasSeenWaiting = true;
            } else if (request.wasSeenWaiting || now - request.receivedAt > SETTLE_MS) {
                request.resolve();
            }
        }
        for (const [sessionId, waiter] of [...this.waiters]) {
            const status = statuses.get(sessionId);
            waiter.missingSince = status ? undefined : waiter.missingSince ?? now;
            if (status === 'idle') { waiter.wasSeenIdle = true; }
            const hasMovedOn = status && status !== 'idle' && waiter.wasSeenIdle;
            if (hasMovedOn || (waiter.missingSince !== undefined && now - waiter.missingSince > MISSING_SESSION_MS)) { waiter.resolve(); }
        }
    }

    optionsFor({ sessionId, liveStatus }: SessionSnapshot, isConnected: boolean): ReplyOptions | undefined {
        // An unanswered older request can only be a leftover, so the newest one counts.
        const request = this.justAnswered.has(sessionId) ? undefined
            : [...this.requests.values()].filter(candidate => candidate.sessionId === sessionId).at(-1)?.view;
        const canWake = this.waiters.has(sessionId);
        const message = canWake ? 'now' : isConnected && liveStatus !== 'idle' ? 'after-turn' : undefined;
        return request || message ? { request, message, queuedMessage: this.messages.get(sessionId) } : undefined;
    }
}
