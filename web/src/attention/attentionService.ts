import { AntigravityAttentionAdapter } from './antigravityAdapter';
import { ClaudeAttentionAdapter } from './claudeAdapter';
import { ClaudeHookSettings } from './claudeHookSettings';
import { Answer, ClaudeReplies, PROMPT_VISIBLE_MS, ReplyOptions } from './claudeReplies';
import { CopilotAttentionAdapter } from './copilotAdapter';
import { FeedCard, FeedStore, Mark } from './feedStore';
import { LocalState } from './localState';
import { Alert, DeliveryPath, Notifier } from './notifier';
import { AdapterResult, AttentionAdapter, AttentionConfig, SessionSnapshot, ToolStatus } from './types';
import { WebPush } from './webPush';
import { canFocusWindows, focusWindowOf } from './windowFocus';

const POLL_INTERVAL_MS = 2_000;
/** Time an open page gets to show an alert before a push is sent. */
const PAGE_HEAD_START_MS = 3_000;
const PUSH_RETRY_MS = 60_000;
const MAX_PUSH_ATTEMPTS = 5;
/** How often an alert that could not be shown is offered again. */
const MAX_RELEASES = 5;
/** A file can be locked for a moment. Keep the last answer for this many reads before reporting it. */
const TOLERATED_FAILURES = 4;

export interface FeedState {
    cards: Array<FeedCard & { reply?: ReplyOptions }>;
    canFocusWindows: boolean;
    /** Whether Claude Code is set up to be answered from here. */
    canReplyToClaude: boolean;
    tools: ToolStatus[];
    activeTags: string[];
    delivery: {
        pushEnabled: boolean;
        pushSubscriptions: number;
        lastPush?: { at: number; ok: boolean; detail: string };
        lastPushArrivedAt?: number;
        lastShownByPageAt?: number;
    };
    /** Longest recent gap between two checks. Large values mean other work blocks the server. */
    slowestCheckMs: number;
}

export type FeedEvent = 'state' | 'alert';
type Listener = (event: FeedEvent, state: FeedState) => void;

interface AdapterSlot { adapter: AttentionAdapter; failures: number; lastSessions: SessionSnapshot[]; status: ToolStatus }

export interface AttentionOptions {
    storage?: LocalState;
    adapters?: AttentionAdapter[];
    push?: WebPush;
    hookSettings?: ClaudeHookSettings;
    /** Address of this server, which the hooks call. */
    origin?: string;
}

/** Runs the adapters while the server runs, and tells pages and browsers what changed. */
export class AttentionService {
    private readonly storage: LocalState;
    private readonly config: AttentionConfig;
    private readonly slots: AdapterSlot[];
    private readonly store: FeedStore;
    private readonly notifier: Notifier;
    readonly replies = new ClaudeReplies();
    private readonly hookSettings: ClaudeHookSettings;
    private readonly origin: string;
    private canReplyToClaude = false;
    private lastCheck: Promise<void> = Promise.resolve();
    private createdPush?: WebPush;
    private listeners = new Set<Listener>();
    private timer?: NodeJS.Timeout;
    private lastState = '';
    private lastCheckAt = 0;
    private recentGaps: number[] = [];
    private pushDueAt = 0;
    private pushAttempts = 0;
    private releases = 0;
    private hasReleasedAlert = false;
    private lastPushArrivedAt?: number;
    private lastShownByPageAt?: number;

    constructor(options: AttentionOptions = {}) {
        this.storage = options.storage ?? new LocalState();
        this.config = this.storage.config();
        this.createdPush = options.push;
        this.hookSettings = options.hookSettings ?? new ClaudeHookSettings();
        this.origin = options.origin ?? 'http://localhost:3333';
        this.store = new FeedStore(this.storage);
        this.notifier = new Notifier(() => this.config.preview);
        const adapters = options.adapters ?? [new CopilotAttentionAdapter(), new AntigravityAttentionAdapter(),
            new ClaudeAttentionAdapter(undefined, sessionId => this.replies.waitingAgents(sessionId))];
        this.slots = adapters
            .filter(adapter => this.config.tools[adapter.tool]?.source !== 'off')
            .map(adapter => ({
                adapter,
                failures: 0,
                lastSessions: [],
                status: { tool: adapter.tool, toolName: adapter.toolName, health: 'ok' },
            }));
    }

    /** Created on first use, so only a server that needs push keys writes them. */
    get push(): WebPush {
        return this.createdPush ??= new WebPush(this.storage);
    }

    start(): void {
        const run = async (): Promise<void> => {
            await this.check(Date.now()).catch(error => console.error('[attention] check failed:', error));
            this.timer = setTimeout(run, POLL_INTERVAL_MS);
            this.timer.unref();
        };
        void run();
    }

    /** Before the first check, the state says nothing yet about tools and settings. */
    whenChecked(): Promise<void> { return this.lastCheck.catch(() => undefined); }

    stop(): void {
        clearTimeout(this.timer);
    }

    /** One at a time, because the adapters remember how far they have read. */
    check(now: number): Promise<void> {
        this.lastCheck = this.lastCheck.catch(() => undefined).then(() => this.runCheck(now));
        return this.lastCheck;
    }

    private async runCheck(now: number): Promise<void> {
        this.trackGap(now);
        const sessions = (await Promise.all(this.slots.map(slot => this.readSlot(slot, now)))).flat();
        this.store.update(sessions);
        this.replies.update(sessions.filter(session => session.tool === 'claude'), now);
        this.canReplyToClaude = this.hookSettings.isConnected(this.origin);
        this.updateAlerts(now);
        this.publishState(now);
        // Not awaited: an unreachable push service must not hold up the next check.
        this.pushIfNobodyShowedIt(now).catch(error => console.error('[attention] push failed:', error));
    }

    private updateAlerts(now: number): void {
        const hasNewAlert = this.notifier.update(this.store.cards(now), now);
        if (hasNewAlert) { this.releases = 0; }
        if (hasNewAlert || this.hasReleasedAlert) { this.announce(now); }
        this.hasReleasedAlert = false;
    }

    private trackGap(now: number): void {
        if (this.lastCheckAt) { this.recentGaps = [...this.recentGaps, now - this.lastCheckAt].slice(-150); }
        this.lastCheckAt = now;
    }

    private async readSlot(slot: AdapterSlot, now: number): Promise<SessionSnapshot[]> {
        const { adapter } = slot;
        let result: AdapterResult;
        try {
            result = await adapter.read(now);
        } catch (error) {
            result = { health: 'unreadable', detail: (error as Error).name, sessions: [] };
        }
        slot.failures = result.health === 'unreadable' ? slot.failures + 1 : 0;
        if (slot.failures > 0 && slot.failures <= TOLERATED_FAILURES) {
            const read = new Set(result.sessions.map(session => session.sessionId));
            slot.lastSessions = [...result.sessions, ...slot.lastSessions.filter(session => !read.has(session.sessionId))];
            return slot.lastSessions;
        }
        slot.lastSessions = result.sessions;
        slot.status = { tool: adapter.tool, toolName: adapter.toolName, health: result.health, detail: result.detail };
        return result.sessions;
    }

    state(now = Date.now()): FeedState {
        return {
            cards: this.store.cards(now).map(({ openCalls, agentCalls, ...card }) =>
                card.tool === 'claude' ? { ...card, reply: this.replies.optionsFor(card, this.canReplyToClaude) } : card),
            canFocusWindows,
            canReplyToClaude: this.canReplyToClaude,
            tools: this.slots.map(slot => slot.status),
            activeTags: this.notifier.activeTags(),
            delivery: {
                pushEnabled: this.config.push,
                pushSubscriptions: this.config.push ? this.push.subscriptionCount : 0,
                lastPush: this.config.push ? this.push.lastResult : undefined,
                lastPushArrivedAt: this.lastPushArrivedAt,
                lastShownByPageAt: this.lastShownByPageAt,
            },
            slowestCheckMs: Math.max(0, ...this.recentGaps),
        };
    }

    /** Calls the listener with the current state at once, then on every change. */
    listen(listener: Listener): () => void {
        this.listeners.add(listener);
        listener('state', this.state());
        if (this.notifier.hasUnclaimed('page')) { listener('alert', this.state()); }
        return () => this.listeners.delete(listener);
    }

    private publishState(now: number): void {
        const state = this.state(now);
        const { slowestCheckMs, ...visible } = state;
        const serialised = JSON.stringify(visible);
        if (serialised === this.lastState) { return; }
        this.lastState = serialised;
        this.emit('state', state);
    }

    private emit(event: FeedEvent, state: FeedState): void {
        this.listeners.forEach(listener => listener(event, state));
    }

    private announce(now: number): void {
        this.pushDueAt = now + PAGE_HEAD_START_MS;
        this.pushAttempts = 0;
        this.emit('alert', this.state(now));
    }

    private async pushIfNobodyShowedIt(now: number): Promise<void> {
        const isDue = this.config.push && now >= this.pushDueAt && this.pushAttempts < MAX_PUSH_ATTEMPTS;
        if (!isDue || !this.notifier.hasUnclaimed('push') || this.push.subscriptionCount === 0) { return; }
        this.pushAttempts += 1;
        this.pushDueAt = now + PUSH_RETRY_MS;
        await this.push.wakeBrowsers(now);
        this.publishState(now);
    }

    claim(via: DeliveryPath, now = Date.now()): { alerts: Alert[]; activeTags: string[] } {
        const alerts = this.notifier.claim(via);
        if (via === 'push') { this.lastPushArrivedAt = now; }
        else if (alerts.length > 0) { this.lastShownByPageAt = now; }
        this.publishState(now);
        return { alerts, activeTags: this.notifier.activeTags() };
    }

    release(tags: string[]): void {
        if (this.notifier.release(tags) && this.releases < MAX_RELEASES) {
            this.releases += 1;
            this.hasReleasedAlert = true;
        }
    }

    mark(key: string, mark: Mark | 'none', now = Date.now()): boolean {
        const wasFound = this.store.setMark(key, mark, now);
        if (wasFound) {
            const card = this.store.cards(now).find(candidate => candidate.key === key);
            if (mark === 'none' && card) { this.notifier.skip(card); }
            this.updateAlerts(now);
            this.publishState(now);
        }
        return wasFound;
    }

    /** Adds or removes the hooks in the user's Claude Code settings. Only ever called by a click on the page. */
    setClaudeReplies(isOn: boolean): void {
        if (isOn) { this.hookSettings.connect(this.origin); } else { this.hookSettings.disconnect(); }
        this.canReplyToClaude = this.hookSettings.isConnected(this.origin);
        this.publishState(Date.now());
    }

    async askFromClaude(payload: Record<string, unknown>, onClose: (cancel: () => void) => void): Promise<object | undefined> {
        const answer = this.replies.ask(payload, Date.now(), onClose);
        // Finds out soon whether the session can prompt at all, so an unattended run is not held up.
        setTimeout(() => {
            this.check(Date.now()).catch(error => console.error('[attention] check failed:', error));
        }, PROMPT_VISIBLE_MS + 100).unref();
        this.publishState(Date.now());
        return answer;
    }

    answer(id: string, answer: Answer): boolean {
        const wasOpen = this.replies.answer(id, answer);
        this.publishState(Date.now());
        return wasOpen;
    }

    /** Returns false when the session cannot take a message right now. */
    sendMessage(key: string, text: string): boolean {
        const card = this.state().cards.find(candidate => candidate.key === key);
        if (!card?.reply?.message) { return false; }
        this.replies.send(card.sessionId, text);
        this.publishState(Date.now());
        return true;
    }

    /** Returns false when the session cannot take a message right now, or there is none to send again. */
    resendMessage(key: string): boolean {
        const card = this.state().cards.find(candidate => candidate.key === key);
        const wasSent = Boolean(card?.reply?.message) && this.replies.resend(card!.sessionId);
        this.publishState(Date.now());
        return wasSent;
    }

    /** Returns false when the message was no longer there. */
    discardMessage(key: string, which: 'queued' | 'undelivered'): boolean {
        const card = this.store.cards(Date.now()).find(candidate => candidate.key === key);
        const wasFound = Boolean(card) && this.replies.discardMessage(card!.sessionId, which);
        this.publishState(Date.now());
        return wasFound;
    }

    async focus(key: string): Promise<boolean> {
        const pid = this.store.cards(Date.now()).find(card => card.key === key)?.pid;
        if (!pid || !canFocusWindows) { return false; }
        await focusWindowOf(pid);
        return true;
    }

    subscribe(endpoint: string): void {
        this.push.subscribe(endpoint);
        this.publishState(Date.now());
    }

    async test(via: DeliveryPath, now = Date.now()): Promise<void> {
        this.notifier.addTest(via);
        if (via === 'page') {
            this.emit('alert', this.state(now));
        } else if (this.config.push) {
            await this.push.wakeBrowsers(now);
            this.publishState(now);
        }
    }
}
