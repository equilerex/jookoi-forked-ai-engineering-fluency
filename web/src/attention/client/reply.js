// The answer form of one session: options of a question, approve or decline, or a free message.
// Used by the Attention page and the live session view.

window.attentionReply = (() => {
    const { element, setText, post } = window.attention;
    const drafts = new Map();

    /** A text field that sends with Enter. Text typed here survives when the form is drawn again. */
    function textField(label, draftKey, submit) {
        const field = element('textarea', { rows: 1, placeholder: label, value: drafts.get(draftKey) ?? '' });
        field.setAttribute('aria-label', label);
        field.addEventListener('input', () => drafts.set(draftKey, field.value));
        field.addEventListener('keydown', event => {
            if (event.key !== 'Enter' || event.shiftKey) { return; }
            event.preventDefault();
            if (!event.isComposing) { submit(); }
        });
        return field;
    }

    /** Disables the form while sending. A failed send leaves it as it was, with the reason. */
    async function send(container, path, body, draftKey) {
        const controls = [...container.querySelectorAll('button, textarea')];
        const status = container.querySelector('[role="status"]');
        controls.forEach(control => { control.disabled = true; });
        try {
            await post(path, body);
            drafts.delete(draftKey);
            container.querySelectorAll('textarea').forEach(field => { field.value = ''; });
            setText(status, 'Sent.');
        } catch (error) {
            setText(status, error.message);
        }
        controls.forEach(control => { control.disabled = false; });
    }

    const button = (label, onclick, className = '') => element('button', { type: 'button', className, onclick, textContent: label });

    function questionForm(container, { id, questions }) {
        const chosen = questions.map(() => new Set());
        // A single question with one possible answer is sent by the click itself.
        const isOneClick = questions.length === 1 && !questions[0].multiSelect;
        const submit = () => {
            const answers = Object.fromEntries(questions.map(({ question }, index) =>
                [question, [...chosen[index], fields[index].value.trim()].filter(Boolean).join(', ')]));
            return send(container, '/api/attention/answer', { id, choice: 'answer', answers }, `${id}-0`);
        };
        const fields = questions.map((question, index) => {
            const field = textField(question.multiSelect ? 'Add your own answer' : 'Or type your own answer', `${id}-${index}`, submit);
            if (!question.multiSelect) { field.addEventListener('input', () => choose(index, undefined)); }
            return field;
        });
        const optionButtons = questions.map((question, index) => question.options.map(({ label, description }) => {
            const option = element('button', { type: 'button', className: 'choice', onclick: () => choose(index, label) }, [label]);
            if (description) { option.append(element('small', { textContent: description })); }
            option.dataset.label = label;
            option.setAttribute('aria-pressed', 'false');
            return option;
        }));

        function choose(index, label) {
            const selection = chosen[index];
            const wasChosen = selection.has(label);
            if (!questions[index].multiSelect) { selection.clear(); }
            if (label !== undefined && !wasChosen) { selection.add(label); }
            if (wasChosen) { selection.delete(label); }
            if (label !== undefined && !questions[index].multiSelect) { fields[index].value = ''; }
            optionButtons[index].forEach(option => option.setAttribute('aria-pressed', String(selection.has(option.dataset.label))));
            if (isOneClick && label !== undefined) { void submit(); }
        }

        return [
            ...questions.map((question, index) => element('fieldset', {}, [
                element('legend', { textContent: question.question }),
                element('div', { className: 'choices' }, [...optionButtons[index], fields[index]]),
            ])),
            button(isOneClick ? 'Send my own answer' : 'Send answers', submit, isOneClick ? '' : 'primary'),
        ];
    }

    function approvalForm(container, { id, kind, toolName, detail, alwaysAllow }) {
        const isPlan = kind === 'plan';
        const answer = choice => send(container, '/api/attention/answer', { id, choice, message: reason.value }, id);
        const reason = textField(isPlan ? 'What should change?' : 'What should it do instead?', id, () => answer('deny'));
        return [
            element('strong', { textContent: isPlan ? 'Approve this plan?' : `Allow ${toolName}?` }),
            element('pre', { textContent: detail, tabIndex: 0 }),
            element('div', { className: 'row' }, [
                button(isPlan ? 'Approve plan' : 'Allow once', () => answer('allow'), 'primary'),
                ...(alwaysAllow ? [button(`Always allow ${alwaysAllow.join(', ')}`, () => answer('always'))] : []),
            ]),
            element('div', { className: 'row' }, [reason, button(isPlan ? 'Ask for changes' : 'Decline', () => answer('deny'))]),
        ];
    }

    function messageForm(container, key, mode, isOpen) {
        const submit = () => {
            if (field.value.trim()) { void send(container, '/api/attention/message', { key, text: field.value }, key); }
        };
        const label = mode === 'now' ? 'Reply to this session' : 'Message for when it finishes this turn';
        const field = textField(label, key, submit);
        const form = element('div', { className: 'row' }, [field, button('Send', submit)]);
        return isOpen ? [form] : [element('details', {}, [element('summary', { className: 'muted', textContent: 'Send a message' }), form])];
    }

    /** Draws the form again only when it asks for something else, so typing is never interrupted. */
    function update(container, card, { isOpen }) {
        const { request, message, queuedMessage } = card?.reply ?? {};
        const shape = request ? request.id : message ? `${message}-${isOpen}` : '';
        container.hidden = !shape;
        if (container.dataset.shape !== shape) {
            container.dataset.shape = shape;
            const content = !shape ? []
                : request?.kind === 'question' ? questionForm(container, request)
                : request ? approvalForm(container, request)
                : messageForm(container, card.key, message, isOpen);
            container.replaceChildren(...content, element('p', { className: 'muted queued' }), element('p', { role: 'status' }));
        }
        const queued = container.querySelector('.queued');
        if (queued) {
            queued.hidden = !queuedMessage;
            setText(queued, queuedMessage ? `Waiting to be sent: ${queuedMessage}` : '');
        }
    }

    return { update };
})();
