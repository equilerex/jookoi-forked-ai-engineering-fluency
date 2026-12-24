// Shows the Markdown that agents write. Builds elements directly and never parses HTML, so text from a
// session cannot become markup or a script.

window.attentionMarkdown = (() => {
    const { element } = window.attention;
    const FENCE = /^( *)(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
    const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*$/;
    const RULE = /^ {0,3}([-*_])( *\1){2,}\s*$/;
    const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:\s+(.*)|)$/;
    const QUOTE = /^ {0,3}> ?/;
    const TABLE_LINE = /^ *\|?( *:?-+:? *\|)+( *:?-+:? *)?$/;
    const MAX_DEPTH = 8;
    // In this order: code, link or image, bare address, bold, struck out, italic, escaped character.
    const INLINE = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)|!?\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*<?([^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)>?(?:\s+["'][^"']*["'])?\s*\)|(https?:\/\/[^\s<>`]*[^\s<>`.,;:!?'")\]*_])|(\*\*|__)(?=\S)([\s\S]*?\S)\6(?!\*)|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([^*]*[^\s*])\*(?!\*)|(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]*[^\s_])_(?![\p{L}\p{N}_])|\\([!-/:-@[-`{-~])/gu;

    function inline(text, depth = 0) {
        if (depth > MAX_DEPTH) { return [text]; }
        const nodes = [];
        let end = 0;
        for (const match of text.matchAll(INLINE)) {
            const [whole, , code, label, target, address, boldMark, bold, struck, starred, underlined, escaped] = match;
            const isInsideWord = boldMark === '__' && /[\p{L}\p{N}_]/u.test(text[match.index - 1] ?? '');
            nodes.push(text.slice(end, match.index));
            end = match.index + whole.length;
            if (code !== undefined) { nodes.push(element('code', { textContent: code.replace(/^ (.*\S.*) $/s, '$1') })); }
            else if (label !== undefined) { nodes.push(...link(inline(label || target, depth + 1), target, label)); }
            else if (address) { nodes.push(...link([address], address)); }
            else if (bold && !isInsideWord) { nodes.push(element('strong', {}, inline(bold, depth + 1))); }
            else if (struck) { nodes.push(element('del', {}, inline(struck, depth + 1))); }
            else if (starred ?? underlined) { nodes.push(element('em', {}, inline(starred ?? underlined, depth + 1))); }
            else { nodes.push(escaped ?? whole); }
        }
        nodes.push(text.slice(end));
        return nodes.filter(node => node !== '');
    }

    /** Only web addresses can be clicked. Any other target, such as a file, stays readable next to its label. */
    function link(content, target, label) {
        if (/^https?:\/\//i.test(target)) { return [element('a', { href: target, target: '_blank', rel: 'noopener noreferrer', title: target }, content)]; }
        return !target || target === label ? content : [...content, element('span', { className: 'muted', textContent: ` (${target})` })];
    }

    const cells = line => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'));

    function table(head, divider, rows) {
        const sides = cells(divider).map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : '');
        const row = (line, tag) => {
            const values = cells(line);
            return element('tr', {}, cells(head).map((_, index) => {
                const cell = element(tag, {}, inline(values[index] ?? ''));
                cell.style.textAlign = sides[index] ?? '';
                return cell;
            }));
        };
        return element('div', { className: 'table' }, [element('table', {}, [element('thead', {}, [row(head, 'th')]), element('tbody', {}, rows.map(line => row(line, 'td')))])]);
    }

    /** Chat messages use single line breaks on purpose, so they are kept. */
    const lines = text => text.split('\n').flatMap((line, index) => index ? [element('br'), ...inline(line)] : inline(line));

    const startsBlock = (line, next = '') => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line)
        || (line.includes('|') && TABLE_LINE.test(next));

    function list(source, start, depth) {
        const [, indent, marker] = ITEM.exec(source[start]);
        const isOrdered = /\d/.test(marker);
        const items = [];
        let isLoose = false;
        let index = start;
        while (index < source.length) {
            const match = ITEM.exec(source[index]);
            if (!match || match[1].length > indent.length + 1 || match[1].length < indent.length || /\d/.test(match[2]) !== isOrdered || RULE.test(source[index])) { break; }
            const inner = [match[3] ?? ''];
            const width = match[1].length + match[2].length + 1;
            index += 1;
            while (index < source.length) {
                const line = source[index];
                const depthOfLine = line.search(/\S/);
                if (depthOfLine < 0) {
                    // A blank line belongs to the item only when more of it follows.
                    const next = source.slice(index).find(candidate => candidate.trim());
                    if (!next || next.search(/\S/) <= indent.length) { break; }
                } else if (depthOfLine <= indent.length && (startsBlock(line) || !source[index - 1].trim())) { break; }
                inner.push(line.slice(Math.min(Math.max(depthOfLine, 0), width)));
                index += 1;
            }
            const task = /^\[([ xX])\]\s+/.exec(inner[0]);
            if (task) { inner[0] = inner[0].slice(task[0].length); }
            const content = blocks(inner, depth + 1);
            // An item that is one line of text needs no paragraph around it.
            if (content[0]?.tagName === 'P') { content.splice(0, 1, ...content[0].childNodes); }
            if (task) { content.unshift(task[1] === ' ' ? '☐ ' : '☑ '); }
            items.push(element('li', task ? { className: 'task' } : {}, content));
            const next = source.slice(index).findIndex(line => line.trim());
            if (next > 0 && ITEM.test(source[index + next])) {
                isLoose = true;
                index += next;
            }
        }
        const node = element(isOrdered ? 'ol' : 'ul', { className: isLoose ? 'loose' : '' }, items);
        if (isOrdered) { node.start = parseInt(marker, 10); }
        return { node, index };
    }

    function blocks(source, depth = 0) {
        if (depth > MAX_DEPTH) { return [element('p', { textContent: source.join('\n') })]; }
        const nodes = [];
        let index = 0;
        while (index < source.length) {
            const line = source[index];
            const fence = FENCE.exec(line);
            const heading = HEADING.exec(line);
            if (!line.trim()) {
                index += 1;
            } else if (fence) {
                const [, indent, mark] = fence;
                const isEnd = candidate => candidate.trim().startsWith(mark) && !candidate.trim().replaceAll(mark[0], '');
                const length = source.slice(index + 1).findIndex(isEnd);
                // A block without an end was cut off, or is still being written.
                const end = length < 0 ? source.length : index + 1 + length;
                const code = source.slice(index + 1, end).map(text => text.slice(Math.min(indent.length, Math.max(0, text.search(/\S/)))));
                nodes.push(element('pre', { tabIndex: 0 }, [element('code', { textContent: code.join('\n') })]));
                index = end + 1;
            } else if (heading) {
                // The page has its own headings, so these start below them.
                nodes.push(element(`h${Math.min(6, heading[1].length + 3)}`, {}, inline(heading[2])));
                index += 1;
            } else if (RULE.test(line)) {
                nodes.push(element('hr'));
                index += 1;
            } else if (QUOTE.test(line)) {
                const start = index;
                while (index < source.length && source[index].trim() && (QUOTE.test(source[index]) || !startsBlock(source[index]))) { index += 1; }
                nodes.push(element('blockquote', {}, blocks(source.slice(start, index).map(text => text.replace(QUOTE, '')), depth + 1)));
            } else if (ITEM.test(line)) {
                const found = list(source, index, depth);
                nodes.push(found.node);
                index = found.index;
            } else if (line.includes('|') && TABLE_LINE.test(source[index + 1] ?? '')) {
                const start = index;
                index += 2;
                while (index < source.length && source[index].includes('|')) { index += 1; }
                nodes.push(table(line, source[start + 1], source.slice(start + 2, index)));
            } else {
                const start = index;
                do { index += 1; } while (index < source.length && source[index].trim() && !startsBlock(source[index], source[index + 1]));
                nodes.push(element('p', {}, lines(source.slice(start, index).map(text => text.trim()).join('\n'))));
            }
        }
        return nodes;
    }

    const shown = new WeakMap();

    /** Draws only when the text changed, so a selection or a scrolled code block survives updates. */
    function show(node, text) {
        if (shown.get(node) === text) { return; }
        shown.set(node, text);
        node.classList.add('markdown');
        node.replaceChildren(...blocks(text.replace(/\r\n?/g, '\n').replaceAll('\t', '    ').split('\n')));
    }

    return { show, inline };
})();
