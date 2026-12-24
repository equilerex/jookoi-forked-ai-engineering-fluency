// The Attention page: every session as a card, the ones that need a person first.

(() => {
    const { STATE_LABELS, element, setText, ago, repoName, liveUrl, stepText, post, connect, renderList } = window.attention;
    const byId = id => document.getElementById(id);
    const notifications = window.parent.attentionNotifications;
    const needsPerson = card => !card.mark && ['approval', 'question', 'review'].includes(card.state);
    let state;
    let focusedKey = new URLSearchParams(window.parent.location.search).get('card');

    async function run(button, action) {
        button.disabled = true;
        try {
            await action();
        } catch (error) {
            setText(byId('test-result'), error.message);
            window.alert(error.message);
        } finally {
            button.disabled = false;
        }
    }

    function createCard() {
        const actionButton = name => element('button', { type: 'button', dataset: { action: name } });
        return element('li', { className: 'card' }, [
            element('div', { className: 'row' }, [element('span', { className: 'chip' }), element('h3'), element('span', { className: 'muted time' })]),
            element('p', { className: 'muted place' }),
            element('p', { className: 'summary' }),
            element('div', { className: 'last-message', tabIndex: 0 }),
            element('p', { className: 'muted latest' }),
            element('div', { className: 'reply', hidden: true }),
            element('div', { className: 'row' }, ['follow', 'focus', 'folder', 'resume', 'snoozed', 'done'].map(actionButton)),
        ]);
    }

    function updateCard(node, card) {
        const find = selector => node.querySelector(selector);
        node.dataset.state = card.mark ? 'handled' : card.state;
        node.classList.toggle('focused', card.key === focusedKey);
        setText(find('.chip'), STATE_LABELS[card.state]);
        setText(find('h3'), card.title || 'Untitled session');
        setText(find('.time'), ago(card.waitingSince));
        setText(find('.place'), [card.toolName, repoName(card.folder), card.folder].filter(Boolean).join(' · '));
        setText(find('.summary'), card.summary);
        // The answer form below shows the same in full.
        const hasRequest = Boolean(card.reply?.requests.length);
        find('.summary').hidden = !card.summary || Boolean(card.message) || hasRequest;
        find('.last-message').hidden = !card.message || hasRequest;
        window.attentionMarkdown.show(find('.last-message'), card.message ?? '');
        window.attentionReply.update(find('.reply'), card, { isOpen: needsPerson(card) });
        const latest = stepText(card.latestStep);
        setText(find('.latest'), `Latest: ${latest}`);
        find('.latest').hidden = !latest || needsPerson(card);

        const setAction = (name, label, isShown, action) => {
            const button = find(`[data-action="${name}"]`);
            button.hidden = !isShown;
            setText(button, label);
            button.onclick = () => run(button, action);
        };
        setAction('follow', 'Follow live', Boolean(card.sessionFile), () => window.parent.postMessage({ type: 'fluency-nav', url: liveUrl(card) }, location.origin));
        setAction('focus', 'Bring to front', Boolean(card.pid) && state.canFocusWindows, () => post('/api/attention/focus', { key: card.key }));
        setAction('folder', 'Open folder', Boolean(card.folder), () => post('/api/open-path', { path: card.folder, mode: 'folder' }));
        setAction('resume', 'Copy resume command', Boolean(card.resumeCommand), () => navigator.clipboard.writeText(card.resumeCommand));
        setAction('snoozed', 'Snooze 15 min', needsPerson(card), () => post('/api/attention/mark', { key: card.key, mark: 'snoozed' }));
        setAction('done', card.mark ? `Undo ${card.mark}` : 'Done', needsPerson(card) || Boolean(card.mark),
            () => post('/api/attention/mark', { key: card.key, mark: card.mark ? 'none' : 'done' }));
    }

    function describeDelivery({ pushEnabled, pushSubscriptions, lastPush, lastPushArrivedAt, lastShownByPageAt }) {
        const { pushProblem } = notifications.status();
        const push = !pushEnabled ? 'Web push is switched off in the config, so a fluency tab has to stay open.'
            : pushProblem ? `Web push is not available (${pushProblem}), so a fluency tab has to stay open.`
            : pushSubscriptions === 0 ? 'Web push is not set up yet.'
            : 'Web push is set up for when no fluency tab is open.';
        return [
            push,
            lastShownByPageAt && `Last shown through a page ${ago(lastShownByPageAt)} ago.`,
            lastPush && `Last push ${ago(lastPush.at)} ago: ${lastPush.detail}.`,
            lastPushArrivedAt && `Last push arrived ${ago(lastPushArrivedAt)} ago.`,
            `Slowest recent check: ${(state.slowestCheckMs / 1000).toFixed(1)}s, normally about 2s.`,
        ].filter(Boolean).join(' ');
    }

    function renderSetup() {
        const { canNotify, permission } = notifications.status();
        const messages = {
            default: 'Get a notification when an agent needs an approval, asks a question or finishes.',
            denied: 'Notifications are blocked for this page. Allow them in the site settings next to the address bar, then reload.',
            unsupported: 'Notifications need this page to be opened on http://localhost in a browser that supports them.',
        };
        byId('setup').hidden = permission === 'granted';
        setText(byId('setup-text'), messages[permission] ?? '');
        byId('enable').hidden = !canNotify || permission !== 'default';
    }

    function render() {
        renderSetup();
        if (!state) { return; }
        const hasClaude = state.tools.some(tool => tool.tool === 'claude' && tool.health !== 'not-installed');
        byId('reply-setup').hidden = !hasClaude || state.canReplyToClaude;
        byId('reply-settings').hidden = !state.canReplyToClaude;
        const waiting = state.cards.filter(needsPerson);
        const others = state.cards.filter(card => !needsPerson(card));
        const blocked = waiting.filter(card => card.state !== 'review').length;
        setText(byId('headline'), blocked ? `${blocked} waiting for an answer` : 'Nobody is waiting for an answer');
        setText(byId('announcement'), `${waiting.length} sessions need you`);
        renderList(byId('needs-you'), waiting, createCard, updateCard);
        renderList(byId('others'), others, createCard, updateCard);
        byId('needs-you-empty').hidden = waiting.length > 0;
        byId('others-empty').hidden = others.length > 0;
        renderList(byId('problems'), state.tools
            .filter(tool => tool.health !== 'ok')
            .map(tool => ({ ...tool, key: tool.tool })), () => element('p', { className: 'panel' }), (node, tool) => {
            const isMissing = tool.health === 'not-installed';
            node.classList.toggle('problem', !isMissing);
            setText(node, isMissing ? `${tool.toolName}: no sessions folder on this machine.`
                : `${tool.toolName} sessions cannot be read, so they may be waiting without showing here. ${tool.detail ?? ''}`);
        });
        setText(byId('delivery'), describeDelivery(state.delivery));
    }

    function focusCard(key) {
        focusedKey = key;
        render();
        document.querySelector('.card.focused')?.scrollIntoView({ block: 'center' });
    }

    byId('enable').addEventListener('click', event => run(event.currentTarget, async () => {
        await notifications.enable();
        render();
    }));
    for (const [id, on] of [['enable-replies', true], ['disable-replies', false]]) {
        byId(id).addEventListener('click', event => run(event.currentTarget, () => post('/api/attention/claude-replies', { on })));
    }
    byId('test-page').addEventListener('click', event => run(event.currentTarget, async () => {
        await post('/api/attention/test', { via: 'page' });
        setText(byId('test-result'), 'Sent. If nothing appears, check the browser and Windows notification settings.');
    }));
    byId('test-push').addEventListener('click', event => run(event.currentTarget, async () => {
        const { lastPush } = await post('/api/attention/test', { via: 'push' });
        setText(byId('test-result'), lastPush ? `${lastPush.detail}. The notification should follow within a few seconds.` : 'Web push is switched off in the config.');
    }));

    window.addEventListener('message', ({ source, data }) => {
        if (source === window.parent && data?.type === 'attention-focus') { focusCard(data.key); }
    });
    let hasScrolled = false;
    connect({
        state(message) {
            state = message.state;
            render();
            if (!hasScrolled && focusedKey) {
                hasScrolled = true;
                focusCard(focusedKey);
            }
        },
        connection({ isConnected }) { byId('connection').hidden = isConnected; },
    });
    setInterval(render, 5000);
    renderSetup();
})();
