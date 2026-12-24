import { LocalState } from './localState';
import { isBlocked, sessionKey, SessionSnapshot, SessionState } from './types';

export type Mark = 'done' | 'snoozed';

export interface FeedCard extends SessionSnapshot {
    key: string;
    /** Set while the person has put this away. A new wait in the same session clears it. */
    mark?: Mark;
}

interface StoredMark {
    mark: Mark;
    state: SessionState;
    waitingSince: number;
    until?: number;
    setAt: number;
}

const MARK_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const STATE_ORDER: SessionState[] = ['approval', 'question', 'review', 'maybe-waiting', 'running', 'idle'];
const MARKS_FILE = 'marks.json';

export class FeedStore {
    private sessions: SessionSnapshot[] = [];
    private marks: Record<string, StoredMark>;

    constructor(private readonly storage: LocalState) {
        this.marks = storage.read<Record<string, StoredMark>>(MARKS_FILE, {});
    }

    update(sessions: SessionSnapshot[]): void {
        this.sessions = sessions;
    }

    /** Most urgent first. Blocked sessions are ordered by longest wait, the rest by newest. */
    cards(now: number): FeedCard[] {
        return this.sessions
            .map(session => ({ ...session, key: sessionKey(session), mark: this.activeMark(session, now) }))
            .sort((first, second) =>
                STATE_ORDER.indexOf(first.state) - STATE_ORDER.indexOf(second.state)
                || (isBlocked(first.state) ? first.waitingSince - second.waitingSince : second.waitingSince - first.waitingSince));
    }

    setMark(key: string, mark: Mark | 'none', now: number, snoozeMs = 15 * 60_000): boolean {
        const session = this.sessions.find(candidate => sessionKey(candidate) === key);
        if (!session) { return false; }
        if (mark === 'none') {
            delete this.marks[key];
        } else {
            this.marks[key] = {
                mark,
                state: session.state,
                waitingSince: session.waitingSince,
                until: mark === 'snoozed' ? now + snoozeMs : undefined,
                setAt: now,
            };
        }
        this.marks = Object.fromEntries(Object.entries(this.marks).filter(([, stored]) => now - stored.setAt < MARK_LIFETIME_MS));
        this.storage.write(MARKS_FILE, this.marks);
        return true;
    }

    private activeMark(session: SessionSnapshot, now: number): Mark | undefined {
        const stored = this.marks[sessionKey(session)];
        const isSameWait = stored && stored.state === session.state && stored.waitingSince === session.waitingSince;
        return isSameWait && (stored.until === undefined || now < stored.until) ? stored.mark : undefined;
    }
}
