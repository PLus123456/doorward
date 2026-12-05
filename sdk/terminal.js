import { textEncoder } from './bytes.js';
import { comboParts, keyName } from './keys.js';
import { openStream } from './stream.js';
import { createVt100 } from './vendored/amt-terminal.js';

const special = new Map(Object.entries({
    esc: '\x1b', tab: '\t', enter: '\r\n', del: '\x1b[3~', backspace: '\x08',
    home: '\x1b[H', end: '\x1b[F', pageup: '\x1b[5~', pagedown: '\x1b[6~', insert: '\x1b[2~',
    f11: '\x1b[23~', f12: '\x1b[24~',
}));
const directions = new Map([['up', 'A'], ['down', 'B'], ['right', 'C'], ['left', 'D']]);

function keySequence(key, { ctrl, alt, shift, applicationKeys }) {
    let sequence;
    if (directions.has(key)) sequence = `\x1b${applicationKeys ? 'O' : '['}${directions.get(key)}`;
    else if (/^f([1-9]|10)$/.test(key)) sequence = `\x1b[O${'PQwxtuqrpM'[Number(key.slice(1)) - 1]}`;
    else sequence = special.get(key);

    if (ctrl) {
        if (/^[a-z@[\\\]^_]$/i.test(key)) sequence = String.fromCharCode(key.toUpperCase().charCodeAt(0) & 31);
        else if (key === ' ') sequence = '\0';
    }
    if (sequence === undefined && [...key].length === 1) sequence = shift ? key.toUpperCase() : key;
    if (!sequence) return '';
    return alt ? `\x1b${sequence}` : sequence;
}

export function openTerminal({ deviceId, container }) {
    const element = container.ownerDocument.createElement('div');
    element.tabIndex = 0;
    element.setAttribute('aria-label', '串口终端');
    Object.assign(element.style, {
        color: '#bbb', backgroundColor: '#000', whiteSpace: 'pre', overflow: 'auto',
        maxHeight: '100%', maxWidth: '100%', fontFamily: 'ui-monospace, monospace', lineHeight: '1.4',
    });
    container.append(element);
    const input = new AbortController();
    const terminal = createVt100(element, send);
    const stream = openStream({
        deviceId,
        kind: 'terminal',
        onReady() { stream.connected(); },
        onBytes: terminal.write,
        onClose() {
            input.abort();
            element.remove();
        },
    });

    function send(text) {
        if (!text || stream.state !== 'connected') return;
        const bytes = textEncoder.encode(text);
        for (let offset = 0; offset < bytes.length; offset += 4096) {
            if (!stream.send(bytes.subarray(offset, offset + 4096))) break;
        }
    }

    function sendKeys(combo) {
        const keys = comboParts(combo);
        if (!keys.length) return;
        const key = keys.pop();
        send(keySequence(key, {
            ctrl: keys.includes('ctrl'), alt: keys.includes('alt'), shift: keys.includes('shift'),
            applicationKeys: terminal.applicationKeys,
        }));
    }

    element.addEventListener('keydown', event => {
        if (event.isComposing || event.metaKey || stream.state !== 'connected') return;
        const key = [...event.key].length === 1 ? event.key : keyName(event.key);
        const sequence = keySequence(key, {
            ctrl: event.ctrlKey, alt: event.altKey, applicationKeys: terminal.applicationKeys,
        });
        if (sequence) {
            event.preventDefault();
            event.stopPropagation();
            send(sequence);
        }
    }, { signal: input.signal });
    element.addEventListener('paste', event => {
        if (stream.state !== 'connected') return;
        event.preventDefault();
        event.stopPropagation();
        send(event.clipboardData?.getData('text/plain'));
    }, { signal: input.signal });

    return {
        get state() { return stream.state; },
        onState: stream.onState,
        onStats: stream.onStats,
        sendKeys,
        typeText: send,
        focus() { element.focus({ preventScroll: true }); },
        close: stream.close,
    };
}
