// Runs in the page shell on every tab: the session bar, the waiting count and notifications.

(() => {
    const { STATE_LABELS, element, setText, ago, repoName, liveUrl, stepText, post, connect, renderList } = window.attention;
    const COLLAPSED_KEY = 'fluency-attention-bar-collapsed';
    const isUrgent = card => !card.mark && (card.state === 'approval' || card.state === 'question');
    const bar = document.getElementById('attention-bar');
    const baseTitle = document.title;
    let state;

    // ---------------------------------------------------------------- session bar

    const list = element('ul', { className: 'attention-bar-list' });
    const heading = element('h2', { textContent: 'Sessions' });
    const toggle = element('button', { type: 'button', className: 'attention-bar-toggle' });
    const notice = element('p', { className: 'attention-bar-notice', hidden: true });
    const empty = element('p', { className: 'attention-bar-notice', textContent: 'No sessions in the last 12 hours.' });
    bar.append(element('header', {}, [heading, toggle]), notice, empty, list);

    function setCollapsed(isCollapsed) {
        bar.classList.toggle('collapsed', isCollapsed);
        toggle.textContent = isCollapsed ? '‹' : '›';
        toggle.setAttribute('aria-expanded', String(!isCollapsed));
        toggle.setAttribute('aria-label', isCollapsed ? 'Show sessions' : 'Hide sessions');
        localStorage.setItem(COLLAPSED_KEY, isCollapsed ? '1' : '');
    }
    toggle.addEventListener('click', () => setCollapsed(!bar.classList.contains('collapsed')));
    setCollapsed(localStorage.getItem(COLLAPSED_KEY) === '1');

    function navigate(url) {
        window.postMessage({ type: 'fluency-nav', url }, location.origin);
        // An Attention page that is already loaded does not notice the new address by itself.
        const { pathname, searchParams } = new URL(url, location.origin);
        if (pathname === '/attention') {
            document.getElementById('view-attention')?.contentWindow.postMessage({ type: 'attention-focus', key: searchParams.get('card') }, location.origin);
        }
    }

    function createEntry() {
        const button = element('button', { type: 'button' }, [
            element('span', { className: 'entry-top' }, [element('span', { className: 'entry-state' }), element('span', { className: 'entry-time' })]),
            element('span', { className: 'entry-title' }),
            element('span', { className: 'entry-repo' }),
            element('span', { className: 'entry-step' }),
        ]);
        return element('li', {}, [button]);
    }

    function updateEntry(node, card) {
        const [button] = node.children;
        const target = card.sessionFile ? liveUrl(card) : `/attention?card=${encodeURIComponent(card.key)}`;
        const openFile = new URLSearchParams(location.search).get('file');
        node.dataset.state = card.mark ? 'handled' : card.state;
        button.onclick = () => navigate(target);
        button.setAttribute('aria-current', String(location.pathname === '/session' && openFile === card.sessionFile));
        const label = STATE_LABELS[card.state];
        setText(node.querySelector('.entry-state'), card.mark ? `${label} (${card.mark})` : label);
        setText(node.querySelector('.entry-time'), ago(card.waitingSince));
        setText(node.querySelector('.entry-title'), card.title || 'Untitled session');
        setText(node.querySelector('.entry-repo'), [card.toolName, repoName(card.folder)].filter(Boolean).join(' · '));
        setText(node.querySelector('.entry-step'), isUrgent(card) ? card.summary : stepText(card.latestStep));
    }

    function render() {
        // The Attention tab shows the same sessions in full.
        bar.hidden = location.pathname === '/attention' || location.pathname === '/';
        if (!state) { return; }
        renderList(list, state.cards, createEntry, updateEntry);
        empty.hidden = state.cards.length > 0;
        const problems = state.tools.filter(tool => tool.health === 'unreadable' || tool.health === 'unknown-format');
        notice.hidden = problems.length === 0;
        setText(notice, problems.map(tool => `${tool.toolName} cannot be read right now.`).join(' '));
        const waiting = state.cards.filter(isUrgent).length;
        setText(heading, waiting ? `Sessions · ${waiting} waiting` : 'Sessions');
        document.title = waiting ? `(${waiting}) ${baseTitle}` : baseTitle;
        setIcon(waiting > 0);
    }

    const icon = element('link', { rel: 'icon', type: 'image/svg+xml' });
    document.head.append(icon);
    function setIcon(hasWaiting) {
        const badge = hasWaiting ? '<circle cx="24" cy="8" r="8" fill="#e5484d"/>' : '';
        const image = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect y="4" width="28" height="28" rx="7" fill="#0e639c"/><path d="M8 13h12M8 18h12M8 23h7" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/>${badge}</svg>`;
        const url = `data:image/svg+xml,${encodeURIComponent(image)}`;
        if (icon.href !== url) { icon.href = url; }
    }

    setInterval(render, 5000);
    window.addEventListener('popstate', render);
    for (const method of ['pushState', 'replaceState']) {
        const original = history[method].bind(history);
        history[method] = (...values) => {
            original(...values);
            render();
        };
    }

    // -------------------------------------------------------------- notifications

    // Permission belongs to one address, so other addresses of the same server only show the bar.
    const canNotify = location.hostname === 'localhost' && 'serviceWorker' in navigator && 'Notification' in window;
    const registration = canNotify ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready) : undefined;
    registration?.catch(error => console.error('Service worker failed:', error));

    async function subscribeToPush() {
        const { publicKey } = await (await fetch('/api/attention/push-key')).json();
        if (!publicKey) { return; }
        const { pushManager } = await registration;
        const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0));
        let subscription = await pushManager.getSubscription();
        const usedKey = subscription?.options.applicationServerKey;
        if (usedKey && !new Uint8Array(usedKey).every((byte, index) => byte === key[index])) {
            await subscription.unsubscribe();
            subscription = null;
        }
        subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        await post('/api/attention/subscription', { endpoint: subscription.endpoint });
    }

    let pushProblem = '';
    async function connectPush() {
        try {
            await subscribeToPush();
            pushProblem = '';
        } catch (error) {
            pushProblem = error.message;
        }
    }

    async function claimAlerts() {
        if (!canNotify || Notification.permission !== 'granted') { return; }
        (await registration).active.postMessage({ type: 'claim' });
    }

    window.attentionNotifications = {
        status: () => ({ canNotify, permission: canNotify ? Notification.permission : 'unsupported', pushProblem }),
        async enable() {
            if (await Notification.requestPermission() === 'granted') {
                await connectPush();
                await claimAlerts();
            }
        },
    };
    if (canNotify && Notification.permission === 'granted') { void connectPush(); }

    if (canNotify) {
        navigator.serviceWorker.addEventListener('message', ({ data }) => {
            if (data?.type === 'attention-open') { navigate(data.url); }
        });
    }

    let lastTags = '';
    connect({
        async state(message) {
            state = message.state;
            render();
            const tags = JSON.stringify(state.activeTags);
            if (canNotify && tags !== lastTags) {
                lastTags = tags;
                (await registration).active.postMessage({ type: 'sync', activeTags: state.activeTags });
            }
        },
        alert: claimAlerts,
        connection({ isConnected }) { bar.classList.toggle('disconnected', !isConnected); },
    });
    render();
})();
