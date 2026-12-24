// Shows every notification of the attention feed. It is woken by an open page or by an empty web push,
// and in both cases asks the local server what to show.

const TEST_TAG = 'attention-test-';
const HANDLED_TAG = 'attention-handled';
const DISPLAY_TIME_MS = 500;

let lastJob = Promise.resolve();
/**
 * Runs jobs one after another. Chromium drops a notification that is still being displayed when
 * getNotifications() is called, which happens as soon as two tabs report at the same time.
 */
function inOrder(job) {
    const result = lastJob.then(job);
    lastJob = result.catch(() => undefined);
    return result;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function post(path, body) {
    const response = await fetch(`/api/attention/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (!response.ok) { throw new Error(`${path} answered ${response.status}`); }
    return response.json();
}

async function closeOutdated(activeTags) {
    const notifications = await self.registration.getNotifications();
    notifications
        .filter(notification => !activeTags.includes(notification.tag) && !notification.tag.startsWith(TEST_TAG) && notification.tag !== HANDLED_TAG)
        .forEach(notification => notification.close());
}

function show(alert) {
    return self.registration.showNotification(alert.title, {
        body: alert.body,
        tag: alert.tag,
        renotify: true,
        requireInteraction: alert.sticky,
        data: { url: alert.url, key: alert.key },
        actions: alert.key
            ? [{ action: 'open', title: 'Open' }, { action: 'snooze', title: 'Snooze 15 min' }]
            : [],
    });
}

async function showWaitingAlerts(via) {
    // Claiming without permission would swallow the alert.
    if (Notification.permission !== 'granted') { return 0; }
    const { alerts, activeTags } = await post('alerts/claim', { via });
    await closeOutdated(activeTags);
    const failedTags = [];
    for (const alert of alerts) {
        try {
            await show(alert);
        } catch {
            failedTags.push(alert.tag);
        }
    }
    if (failedTags.length > 0) { await post('alerts/release', { tags: failedTags }); }
    if (alerts.length > 0) { await new Promise(resolve => setTimeout(resolve, DISPLAY_TIME_MS)); }
    return alerts.length - failedTags.length;
}

/** Browsers require every push to show something, also when it arrives too late to matter. */
async function handlePush() {
    let title = 'Already handled, nothing is waiting';
    try {
        if (await showWaitingAlerts('push') > 0) { return; }
    } catch {
        title = 'An agent was waiting, but the fluency server is not running';
    }
    await self.registration.showNotification(title, { tag: HANDLED_TAG, silent: true, data: { url: '/attention' } });
}

async function openPage(url) {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = windows.find(client => client.frameType === 'top-level');
    if (!page) { return self.clients.openWindow(url); }
    await page.focus();
    page.postMessage({ type: 'attention-open', url });
}

self.addEventListener('push', event => event.waitUntil(inOrder(handlePush)));

self.addEventListener('message', event => {
    const { type, activeTags } = event.data ?? {};
    if (type === 'claim') { event.waitUntil(inOrder(() => showWaitingAlerts('page'))); }
    if (type === 'sync') { event.waitUntil(inOrder(() => closeOutdated(activeTags))); }
});

self.addEventListener('notificationclick', event => {
    const { url, key } = event.notification.data ?? {};
    event.notification.close();
    event.waitUntil(event.action === 'snooze' ? post('mark', { key, mark: 'snoozed' }) : openPage(url ?? '/attention'));
});
