import * as crypto from 'crypto';
import { callFingerprint, describeInput } from './text';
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
    /** `preview` is Markdown, or HTML when the app that runs Claude Code asked for that. */
    options: Array<{ label: string; description?: string; preview?: string }>;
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
    /** Everything open, oldest first. Subagents can ask at the same time. */
    requests: ReplyRequest[];
    /** `now` wakes the session, `after-turn` keeps the message until it finishes. */
    message?: 'now' | 'after-turn';
    queuedMessage?: string;
    /** The turn was stopped, so Claude Code never asked for the message. It is not sent on its own any more. */
    undeliveredMessage?: string;
}

export interface Answer {
    choice: 'answer' | 'allow' | 'always' | 'deny';
    answers?: Record<string, string>;
    message?: string;
}

interface OpenRequest { sessionId: string; agentId?: string; receivedAt: number; wasSeenWaiting: boolean; notWaitingSince?: number; call: string; wasSeenOpen: boolean; view: ReplyRequest; input: Fields; rules: Fields[]; resolve: (output?: object) => void }
interface MessageWaiter { wasSeenIdle: boolean; missingSince?: number; resolve: (message?: string) => void }

/**
 * A session that shows a prompt says so in its status file within milliseconds. One that never does cannot
 * prompt, such as `claude -p`, and must not be held up.
 */
export const PROMPT_VISIBLE_MS = 900;
/** Between two prompts the status is briefly something else. */
const SETTLED_MS = 5_000;
/** For a session whose status is missing or does not fit an open request. */
const UNCLEAR_MS = 10_000;
/** A finished turn asks for a message at once. After this long it was interrupted. */
const NO_HOOK_MS = 6_000;
const MISSING_SESSION_MS = 60_000;
export const MESSAGE_INTRO = 'The user typed this message to you in their attention feed. Treat it as their next message:';

const decision = (value: object): object => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: value } });

export class ClaudeReplies {
    private requests = new Map<string, OpenRequest>();
    private waiters = new Map<string, MessageWaiter>();
    private messages = new Map<string, string>();
    private undelivered = new Map<string, string>();
    /** Since when a session with a queued message has been idle without asking for it. */
    private idleSince = new Map<string, number>();
    private missingSince = new Map<string, number>();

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
                agentId: /^[\w-]+$/.test(String(payload.agent_id ?? '')) ? String(payload.agent_id) : undefined,
                call: callFingerprint(toolName, payload.tool_input), wasSeenOpen: false,
                view: {
                    id, toolName,
                    kind: isQuestion ? 'question' : isPlan ? 'plan' : 'permission',
                    detail: isQuestion ? '' : isPlan && typeof input.plan === 'string' ? input.plan : describeInput(toolName, input),
                    questions: isQuestion ? input.questions : undefined,
                    alwaysAllow: !isPlan && rules.length > 0
                        ? rules.flatMap(entry => entry.rules.map((rule: Fields) => rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : String(rule.toolName)))
                        : undefined,
                },
            });
            onClose(() => settle());
        });
    }

    /** Subagents of a session that wait for an answer. */
    waitingAgents(sessionId: string): string[] {
        return [...new Set([...this.requests.values()].filter(request => request.sessionId === sessionId).flatMap(request => request.agentId ?? []))];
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
        this.messages.set(sessionId, joinTexts(this.messages.get(sessionId), text.trim()));
        this.idleSince.delete(sessionId);
        this.deliver(sessionId);
    }

    /** Sends the message again that an interrupted turn never asked for. Returns false when there is none. */
    resend(sessionId: string): boolean {
        const text = this.undelivered.get(sessionId);
        if (!text) { return false; }
        this.undelivered.delete(sessionId);
        this.send(sessionId, text);
        return true;
    }

    /** Returns false when there was nothing left to take back, usually because the session already has it. */
    discardMessage(sessionId: string, which: 'queued' | 'undelivered'): boolean {
        return (which === 'queued' ? this.messages : this.undelivered).delete(sessionId);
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
        const byId = new Map(sessions.map(session => [session.sessionId, session]));
        for (const request of [...this.requests.values()]) {
            if (isSettled(request, byId.get(request.sessionId), now)) { request.resolve(); }
        }
        for (const [sessionId, waiter] of [...this.waiters]) {
            const status = byId.get(sessionId)?.liveStatus;
            waiter.missingSince = status ? undefined : waiter.missingSince ?? now;
            if (status === 'idle') { waiter.wasSeenIdle = true; }
            // Only "busy" is a new turn. An open menu also counts as "waiting".
            const hasMovedOn = status === 'busy' && waiter.wasSeenIdle;
            if (hasMovedOn || (waiter.missingSince !== undefined && now - waiter.missingSince > MISSING_SESSION_MS)) { waiter.resolve(); }
        }
        for (const sessionId of new Set([...this.messages.keys(), ...this.undelivered.keys()])) {
            this.updateMessage(sessionId, byId.get(sessionId), now);
        }
    }

    private updateMessage(sessionId: string, session: SessionSnapshot | undefined, now: number): void {
        const since = (map: Map<string, number>, applies: boolean): number => {
            if (!applies) { map.delete(sessionId); return 0; }
            map.set(sessionId, map.get(sessionId) ?? now);
            return now - map.get(sessionId)!;
        };
        if (since(this.missingSince, !session) > MISSING_SESSION_MS) {
            this.messages.delete(sessionId);
            this.undelivered.delete(sessionId);
            this.missingSince.delete(sessionId);
        }
        const message = this.messages.get(sessionId);
        if (since(this.idleSince, Boolean(message) && session?.liveStatus === 'idle') > NO_HOOK_MS) {
            this.messages.delete(sessionId);
            this.undelivered.set(sessionId, joinTexts(this.undelivered.get(sessionId), message!));
            this.idleSince.delete(sessionId);
        }
    }

    optionsFor(session: SessionSnapshot, isConnected: boolean): ReplyOptions | undefined {
        const { sessionId } = session;
        const requests = [...this.requests.values()].filter(request => request.sessionId === sessionId).map(request => request.view);
        const isInTurn = session.liveStatus === 'busy' || isPrompting(session);
        const message = this.waiters.has(sessionId) ? 'now' : isConnected && isInTurn ? 'after-turn' : undefined;
        const queuedMessage = this.messages.get(sessionId);
        const undeliveredMessage = this.undelivered.get(sessionId);
        return requests.length > 0 || message || queuedMessage || undeliveredMessage
            ? { requests, message, queuedMessage, undeliveredMessage } : undefined;
    }
}

const joinTexts = (...texts: Array<string | undefined>): string => texts.filter(Boolean).join('\n\n');

/** Waiting for an answer, not in a menu the person opened. */
function isPrompting(session: SessionSnapshot | undefined): boolean {
    return session?.liveStatus === 'waiting' && session.state !== 'maybe-waiting';
}

/** Notes what the session shows now, and says whether the request was answered there. */
function isSettled(request: OpenRequest, session: SessionSnapshot | undefined, now: number): boolean {
    // A subagent's calls are only in its own transcript. The same call in the main one is another request.
    const openCalls = request.agentId ? session?.agentCalls?.[request.agentId] : session?.openCalls;
    if (openCalls?.includes(request.call)) {
        request.wasSeenOpen = true;
    } else if (request.wasSeenOpen && openCalls) {
        return true;
    }
    if (isPrompting(session)) {
        request.wasSeenWaiting = true;
        request.notWaitingSince = undefined;
        return false;
    }
    if (session?.liveStatus === 'waiting') {
        // An open menu hides whether the request is still there.
        request.notWaitingSince = undefined;
        return false;
    }
    if (session?.liveStatus === 'busy' && !request.wasSeenWaiting) { return now - request.receivedAt >= PROMPT_VISIBLE_MS; }
    request.notWaitingSince ??= now;
    return now - request.notWaitingSince >= (session && request.wasSeenWaiting ? SETTLED_MS : UNCLEAR_MS);
}
