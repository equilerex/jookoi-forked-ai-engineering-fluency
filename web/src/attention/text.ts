const MAX_SUMMARY_LENGTH = 500;

/** One line of plain text, cut to a length that fits a card. */
export function shorten(value: unknown, maxLength = MAX_SUMMARY_LENGTH): string {
    if (typeof value !== 'string') { return ''; }
    const text = value.replace(/\s+/g, ' ').trim();
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** The end of a message, where an agent puts its question or conclusion. */
export function shortenFromEnd(value: string, maxLength = MAX_SUMMARY_LENGTH): string {
    const text = value.replace(/\s+/g, ' ').trim();
    return text.length > maxLength ? `…${text.slice(1 - maxLength)}` : text;
}

/** A guess: the last message ends by asking something. */
export function endsWithQuestion(value: string): boolean {
    return /\?["'”’)\]*_`]*$/.test(value.trim());
}

/** Reads the question out of an "ask the user" tool call, whichever common field holds it. */
export function questionFrom(input: unknown): string {
    if (!input || typeof input !== 'object') { return ''; }
    const fields = input as Record<string, unknown>;
    for (const name of ['question', 'message', 'prompt', 'header']) {
        if (typeof fields[name] === 'string') { return shorten(fields[name]); }
    }
    if (Array.isArray(fields.questions)) {
        return shorten(fields.questions.map(item => typeof item === 'string' ? item : questionFrom(item)).filter(Boolean).join(' '));
    }
    return '';
}
