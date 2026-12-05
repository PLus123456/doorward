/**
 * @description Remote Terminal
 * @author Ylian Saint-Hilaire
 * @version v0.0.2c
 * 本项目从 MeshCommander 复用 CP437 字形表和 BIOS 终端约定，重写解析和绘制。
 */

const columns = 80;
const rows = 25;
const historyLimit = 800;
const colors = [
    '#000', '#b00', '#0b0', '#bb0', '#33b', '#b0b', '#0bb', '#bbb',
    '#555', '#f55', '#5f5', '#ff5', '#77f', '#f5f', '#5ff', '#fff',
];
const cp437 = [
    'ÇüéâäàåçêëèïîìÄÅ', 'ÉæÆôöòûùÿÖÜ¢£¥₧ƒ', 'áíóúñÑªº¿⌐¬½¼¡«»', '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐',
    '└┴┬├─┼╞╟╚╔╩╦╠═╬╧', '╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀', 'αßΓπΣσµτΦΘΩδ∞φε∩', '≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ',
].join('');
const decGraphics = new Map(Object.entries({ j: '┘', k: '┐', l: '┌', m: '└', n: '┼', q: '─', t: '├', u: '┤', v: '┴', w: '┬', x: '│' }));
const defaultStyle = 7;
const inverse = 256;
const underlined = 512;

function makeRow(style = defaultStyle) {
    return { characters: Array(columns).fill(' '), styles: new Uint16Array(columns).fill(style) };
}

function decodeSerial(bytes, inputCarry, decoder) {
    let data = bytes;
    if (inputCarry.length) {
        data = new Uint8Array(inputCarry.length + bytes.length);
        data.set(inputCarry);
        data.set(bytes, inputCarry.length);
    }
    let index = 0;
    let text = '';
    // 主机操作系统常用 UTF-8，固件经常使用 CP437。保留跨包的 UTF-8 字符。
    while (index < data.length) {
        const first = data[index];
        if (first < 128) {
            text += String.fromCharCode(first);
            index++;
            continue;
        }
        const size = first >= 0xc2 && first <= 0xf4 ? (first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4) : 1;
        let end = index + 1;
        while (end < index + size && end < data.length && (data[end] & 0xc0) === 0x80) end++;
        if (size > 1 && end === index + size) {
            try {
                text += decoder.decode(data.subarray(index, end));
                index = end;
                continue;
            } catch { /* 这些字节不是有效的 UTF-8。 */ }
        } else if (size > 1 && end === data.length) {
            break;
        }
        text += cp437[first - 128];
        index++;
    }
    return [text, data.slice(index)];
}

export function createVt100(root, send) {
    const document = root.ownerDocument;
    const history = document.createElement('div');
    const screen = document.createElement('div');
    root.append(history, screen);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let carry = new Uint8Array();
    let lines = Array.from({ length: rows }, () => makeRow());
    let position = { x: 0, y: 0 };
    let saved = { ...position };
    let alternate;
    let top = 0;
    let bottom = rows - 1;
    let style = defaultStyle;
    let cursor = true;
    let applicationKeys = false;
    let wrap = true;
    let wrapPending = false;
    let characterSet = 0;
    const graphics = [false, false];
    let mode = 'text';
    let sequence = '';

    function positionAt(x, y) {
        position.x = Math.min(columns - 1, Math.max(0, x));
        position.y = Math.min(rows - 1, Math.max(0, y));
        wrapPending = false;
    }

    function drawRow({ characters, styles }, cursorColumn = -1) {
        const row = document.createElement('div');
        let color;
        let run;
        let text = '';
        for (let column = 0; column < columns; column++) {
            const nextColor = styles[column] ^ (column === cursorColumn ? inverse : 0);
            if (nextColor !== color) {
                if (run) run.textContent = text;
                color = nextColor;
                run = document.createElement('span');
                const fg = color & 15;
                const bg = (color >> 4) & 15;
                run.style.color = colors[(color & inverse) ? bg : fg];
                run.style.backgroundColor = colors[(color & inverse) ? fg : bg];
                if (color & underlined) run.style.textDecoration = 'underline';
                row.append(run);
                text = '';
            }
            text += characters[column];
        }
        run.textContent = text;
        return row;
    }

    function scroll(count, start = top, end = bottom) {
        if (start < top || start > end) return;
        const amount = Math.min(Math.abs(count), end - start + 1);
        const blank = Array.from({ length: amount }, () => makeRow(style));
        if (count > 0) {
            const removed = lines.splice(start, amount);
            lines.splice(end - amount + 1, 0, ...blank);
            if (start === 0 && end === rows - 1 && !alternate) {
                for (const line of removed) history.append(drawRow(line));
                while (history.childElementCount > historyLimit) history.firstElementChild.remove();
            }
        } else {
            lines.splice(end - amount + 1, amount);
            lines.splice(start, 0, ...blank);
        }
    }

    function index(direction) {
        if (direction === 1 && position.y === bottom) scroll(1);
        else if (direction === -1 && position.y === top) scroll(-1);
        else positionAt(position.x, position.y + direction);
        wrapPending = false;
    }

    function erase(row, start = 0, end = columns) {
        lines[row].characters.fill(' ', start, end);
        lines[row].styles.fill(style, start, end);
        wrapPending = false;
    }

    function eraseDisplay(option) {
        const { x, y } = position;
        if (option === 0) {
            erase(y, x);
            for (let row = y + 1; row < rows; row++) erase(row);
        } else if (option === 1) {
            for (let row = 0; row < y; row++) erase(row);
            erase(y, 0, x + 1);
        } else if (option === 2) {
            for (let row = 0; row < rows; row++) erase(row);
        } else if (option === 3) history.replaceChildren();
    }

    function changeStyle(parameters) {
        for (const parameter of parameters) {
            if (parameter === 0) style = defaultStyle;
            else if (parameter === 1) style |= 8;
            else if (parameter === 22) style &= ~8;
            else if (parameter === 4) style |= underlined;
            else if (parameter === 24) style &= ~underlined;
            else if (parameter === 7) style |= inverse;
            else if (parameter === 27) style &= ~inverse;
            else if (parameter >= 30 && parameter <= 37) style = (style & ~7) | (parameter - 30);
            else if (parameter >= 90 && parameter <= 97) style = (style & ~15) | (parameter - 82);
            else if (parameter === 39) style = (style & ~15) | defaultStyle;
            else if (parameter >= 40 && parameter <= 47) style = (style & ~240) | ((parameter - 40) << 4);
            else if (parameter >= 100 && parameter <= 107) style = (style & ~240) | ((parameter - 92) << 4);
            else if (parameter === 49) style &= ~240;
        }
    }

    function changeMode(parameters, enabled) {
        for (const parameter of parameters) {
            if (parameter === 1) applicationKeys = enabled;
            if (parameter === 7) wrap = enabled;
            if (parameter === 25) cursor = enabled;
            if (parameter !== 47 && parameter !== 1047 && parameter !== 1049) continue;
            if (enabled && !alternate) {
                alternate = { lines, position: { ...position }, top, bottom };
                lines = Array.from({ length: rows }, () => makeRow());
                top = 0;
                bottom = rows - 1;
                positionAt(0, 0);
            }
            if (!enabled && alternate) {
                ({ lines, position, top, bottom } = alternate);
                alternate = undefined;
            }
        }
    }

    function execute(command, parameters) {
        if (!/^\??[\d;]*$/.test(parameters)) return;
        const options = parameters.replace(/^\?/, '').split(';').map(Number);
        if (parameters.startsWith('?')) {
            if (command === 'h' || command === 'l') changeMode(options, command === 'h');
            return;
        }
        const [option, column] = options;
        const n = option || 1;
        const { x, y } = position;
        switch (command) {
            case 'A': positionAt(x, y - n); break;
            case 'B': positionAt(x, y + n); break;
            case 'C': positionAt(x + n, y); break;
            case 'D': positionAt(x - n, y); break;
            case 'E': positionAt(0, y + n); break;
            case 'F': positionAt(0, y - n); break;
            case 'G': positionAt(n - 1, y); break;
            case 'd': positionAt(x, n - 1); break;
            case 'H':
            case 'f': positionAt((column || 1) - 1, n - 1); break;
            case 'J': eraseDisplay(option); break;
            case 'K':
                if (option === 0) erase(y, x);
                if (option === 1) erase(y, 0, x + 1);
                if (option === 2) erase(y);
                break;
            case 'X': erase(y, x, Math.min(columns, x + n)); break;
            case 'P': {
                const row = lines[y];
                const amount = Math.min(n, columns - x);
                row.characters.copyWithin(x, x + amount);
                row.styles.copyWithin(x, x + amount);
                erase(y, columns - amount);
                break;
            }
            case '@': {
                const row = lines[y];
                const amount = Math.min(n, columns - x);
                row.characters.copyWithin(x + amount, x);
                row.styles.copyWithin(x + amount, x);
                erase(y, x, x + amount);
                break;
            }
            case 'L': scroll(-n, y); break;
            case 'M': scroll(n, y); break;
            case 'S': scroll(n); break;
            case 'T': scroll(-n); break;
            case 'r': {
                const end = Math.min(rows, column || rows) - 1;
                if (n - 1 < end) [top, bottom] = [n - 1, end];
                positionAt(0, 0);
                break;
            }
            case 'm': changeStyle(options); break;
            case 's': saved = { ...position }; break;
            case 'u': positionAt(saved.x, saved.y); break;
            case 'n':
                if (option === 5) send('\x1b[0n');
                if (option === 6) send(`\x1b[${y + 1};${x + 1}R`);
                break;
            case 'c': if (option === 0) send('\x1b[?1;2c'); break;
        }
    }

    function escape(character) {
        mode = 'text';
        switch (character) {
            case '[': mode = 'csi'; sequence = ''; break;
            case ']': case 'P': case 'X': case '^': case '_': mode = 'ignored'; break;
            case '(': mode = 'g0'; break;
            case ')': mode = 'g1'; break;
            case '=': applicationKeys = true; break;
            case '>': applicationKeys = false; break;
            case '7': saved = { ...position }; break;
            case '8': positionAt(saved.x, saved.y); break;
            case 'D': index(1); break;
            case 'E': positionAt(0, position.y); index(1); break;
            case 'M': index(-1); break;
            case 'c':
                lines = Array.from({ length: rows }, () => makeRow());
                top = 0;
                bottom = rows - 1;
                style = defaultStyle;
                cursor = wrap = true;
                applicationKeys = false;
                positionAt(0, 0);
                break;
        }
    }

    function characterInput(character) {
        if (mode === 'ignored' || mode === 'ignoredEscape') {
            if (character === '\x07' || (mode === 'ignoredEscape' && character === '\\')) mode = 'text';
            else mode = character === '\x1b' ? 'ignoredEscape' : 'ignored';
            return;
        }
        if (character === '\x1b') { mode = 'escape'; return; }
        if (mode === 'escape') { escape(character); return; }
        if (mode === 'g0' || mode === 'g1') {
            graphics[mode === 'g0' ? 0 : 1] = character === '0';
            mode = 'text';
            return;
        }
        if (mode === 'csi') {
            if (character >= '@' && character <= '~') { execute(character, sequence); mode = 'text'; }
            else if (sequence.length < 128) sequence += character;
            else mode = 'text';
            return;
        }
        switch (character) {
            case '\r': positionAt(0, position.y); return;
            case '\n': case '\v': case '\f': index(1); return;
            case '\b': positionAt(position.x - 1, position.y); return;
            case '\t': positionAt(position.x + 8 - position.x % 8, position.y); return;
            case '\x0e': characterSet = 1; return;
            case '\x0f': characterSet = 0; return;
            case '\x10': character = ' '; break;
            case '\x18': character = '↑'; break;
            case '\x19': character = '↓'; break;
            default: if (character < ' ' || character === '\x7f') return;
        }
        if (wrapPending && wrap) {
            position.x = 0;
            index(1);
        }
        const { x, y } = position;
        const line = lines[y];
        line.characters[x] = (graphics[characterSet] && decGraphics.get(character)) || character;
        line.styles[x] = style;
        wrapPending = x === columns - 1;
        if (!wrapPending) position.x++;
    }

    function render() {
        screen.replaceChildren(...lines.map((line, row) => drawRow(line, cursor && position.y === row ? position.x : -1)));
    }

    render();
    return {
        get applicationKeys() { return applicationKeys; },
        write(bytes) {
            const atBottom = root.scrollHeight - root.scrollTop - root.clientHeight <= 4;
            let text;
            [text, carry] = decodeSerial(bytes, carry, decoder);
            for (const character of text) characterInput(character);
            render();
            if (atBottom) root.scrollTop = root.scrollHeight;
        },
    };
}
