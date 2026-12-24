import * as path from 'path';
import { FeedCard } from './feedStore';
import { isBlocked } from './types';
import { shorten } from './text';

export interface Alert {
    /** Notifications with the same tag replace each other. */
    tag: string;
    title: string;
    body: string;
    /** Page to open on click. */
    url: string;
    /** Stays on screen until dismissed. */
    sticky: boolean;
    /** Set when the alert is about one session, which can then be snoozed from the notification. */
    key?: string;
    /** Limits a test alert to the path it is testing. */
    onlyVia?: DeliveryPath;
}

export type DeliveryPath = 'page' | 'push';

const REVIEW_INTERVAL_MS = 5 * 60_000;
/** Requests that are approved automatically are gone within this time. */
const SETTLE_MS = 1_500;
const MANY_AT_ONCE = 3;
const REVIEW_TAG = 'attention-finished';
const SUMMARY_TAG = 'attention-waiting';

const repoOf = (card: FeedCard): string => path.win32.basename(card.folder) || card.title || 'unknown folder';
const fingerprintOf = (card: FeedCard): string => `${card.key}|${card.state}|${card.waitingSince}`;
const unique = (values: string[]): string => [...new Set(values)].join(', ');

/** Decides what deserves an alert, and keeps each one until something has shown it. */
export class Notifier {
    private announced = new Set<string>();
    private pendingReviews = new Map<string, FeedCard>();
    private lastReviewAlertAt = 0;
    private unclaimed = new Map<string, Alert>();
    private claimed = new Map<string, Alert>();
    private tagsBySession = new Map<string, Set<string>>();
    private isFirstUpdate = true;

    constructor(private readonly showPreview: () => boolean) {}

    /** Returns true when there is a new alert to deliver. */
    update(allCards: FeedCard[], now: number): boolean {
        const cards = allCards.filter(card => !card.mark && (isBlocked(card.state) || card.state === 'review'));
        const current = new Set(cards.map(fingerprintOf));
        this.forgetGone(current);

        const fresh = cards.filter(card => !this.announced.has(fingerprintOf(card)) && (card.state === 'review' || now - card.waitingSince >= SETTLE_MS));
        fresh.forEach(card => this.announced.add(fingerprintOf(card)));

        const blocked = fresh.filter(card => isBlocked(card.state));
        const before = this.unclaimed.size;
        const summarise = blocked.length >= MANY_AT_ONCE || (this.isFirstUpdate && blocked.length > 1);
        if (summarise) { this.addBlockedSummary(blocked); } else { blocked.forEach(card => this.addBlocked(card)); }

        // Work that finished before the server started is on the page, but is no news.
        if (!this.isFirstUpdate) {
            fresh.filter(card => card.state === 'review').forEach(card => this.pendingReviews.set(fingerprintOf(card), card));
        }
        const hasReviewAlert = this.addReviews(now);
        this.isFirstUpdate = false;
        return blocked.length > 0 || hasReviewAlert || this.unclaimed.size > before;
    }

    /** Keeps a card quiet that the person just brought back. */
    skip(card: FeedCard): void {
        this.announced.add(fingerprintOf(card));
    }

    private forgetGone(current: Set<string>): void {
        for (const fingerprint of this.announced) {
            if (!current.has(fingerprint)) { this.announced.delete(fingerprint); }
        }
        for (const fingerprint of this.pendingReviews.keys()) {
            if (!current.has(fingerprint)) { this.pendingReviews.delete(fingerprint); }
        }
        for (const [tag, fingerprints] of this.tagsBySession) {
            for (const fingerprint of fingerprints) {
                if (!current.has(fingerprint)) { fingerprints.delete(fingerprint); }
            }
            if (fingerprints.size === 0) {
                this.tagsBySession.delete(tag);
                this.unclaimed.delete(tag);
                this.claimed.delete(tag);
            }
        }
    }

    private add(alert: Alert, cards: FeedCard[]): void {
        this.unclaimed.set(alert.tag, alert);
        this.tagsBySession.set(alert.tag, new Set(cards.map(fingerprintOf)));
    }

    private addBlocked(card: FeedCard): void {
        const action = card.state === 'approval' ? 'needs approval' : 'has a question';
        this.add({
            tag: card.key,
            title: `${card.toolName} ${action} · ${repoOf(card)}`,
            body: this.showPreview() ? shorten(card.summary, 200) : '',
            url: `/attention?card=${encodeURIComponent(card.key)}`,
            sticky: true,
            key: card.key,
        }, [card]);
    }

    private addBlockedSummary(cards: FeedCard[]): void {
        this.add({
            tag: SUMMARY_TAG,
            title: `${cards.length} sessions are waiting for you`,
            body: unique(cards.map(repoOf)),
            url: '/attention',
            sticky: true,
        }, cards);
    }

    private addReviews(now: number): boolean {
        const cards = [...this.pendingReviews.values()];
        if (cards.length === 0 || now - this.lastReviewAlertAt < REVIEW_INTERVAL_MS) { return false; }
        this.pendingReviews.clear();
        this.lastReviewAlertAt = now;
        const [first] = cards;
        const isSingle = cards.length === 1;
        this.add({
            tag: REVIEW_TAG,
            title: isSingle ? `${first.toolName} finished · ${repoOf(first)}` : `${cards.length} sessions finished`,
            body: isSingle ? (this.showPreview() ? shorten(first.summary, 200) : '') : unique(cards.map(repoOf)),
            url: isSingle ? `/attention?card=${encodeURIComponent(first.key)}` : '/attention',
            sticky: false,
        }, cards);
        return true;
    }

    addTest(via: DeliveryPath): void {
        this.unclaimed.set(`attention-test-${via}`, {
            tag: `attention-test-${via}`,
            title: 'Test notification',
            body: via === 'page' ? 'Sent through this open page.' : 'Sent through web push.',
            url: '/attention',
            sticky: false,
            onlyVia: via,
        });
    }

    hasUnclaimed(via?: DeliveryPath): boolean {
        return this.alertsFor(via).length > 0;
    }

    /** Hands out each alert once, so two open tabs cannot both show it. */
    claim(via: DeliveryPath): Alert[] {
        const alerts = this.alertsFor(via);
        alerts.forEach(alert => {
            this.unclaimed.delete(alert.tag);
            this.claimed.set(alert.tag, alert);
        });
        return alerts;
    }

    /** Puts alerts back when showing them failed. Returns true when any of them still matters. */
    release(tags: string[]): boolean {
        const alerts = tags.flatMap(tag => this.tagsBySession.has(tag) && !this.unclaimed.has(tag) ? this.claimed.get(tag) ?? [] : []);
        alerts.forEach(alert => this.unclaimed.set(alert.tag, alert));
        return alerts.length > 0;
    }

    /** Tags that still mean something. Notifications with any other tag can be closed. */
    activeTags(): string[] {
        return [...this.tagsBySession.keys()];
    }

    private alertsFor(via?: DeliveryPath): Alert[] {
        return [...this.unclaimed.values()].filter(alert => !alert.onlyVia || !via || alert.onlyVia === via);
    }
}
