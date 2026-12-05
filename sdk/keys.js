const names = new Map([
    ['Escape', 'esc'], ['Delete', 'del'], ['ArrowUp', 'up'], ['ArrowDown', 'down'],
    ['ArrowLeft', 'left'], ['ArrowRight', 'right'], ['Control', 'ctrl'], ['Meta', 'win'],
]);

const modifiers = new Set(['ctrl', 'alt', 'shift', 'win']);

export function keyName(key) { return names.get(key) ?? key.toLowerCase(); }

export function comboParts(combo) {
    // 单独的 + 和以 + 结尾的组合都可以表示加号键。
    const input = combo.length > 1 ? combo.trim().toLowerCase() : combo.toLowerCase();
    const keys = input.endsWith('++') ? [...input.slice(0, -2).split('+'), '+'] : input.split('+');
    if (input === '+') return ['+'];
    if (keys.length > 5 || keys.some(key => !key)) return [];
    if (!keys.slice(0, -1).every(key => modifiers.has(key))) return [];
    return [...new Set(keys)];
}
