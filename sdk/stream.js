const messages = Object.freeze({
    user: '已断开。',
    busy: '这台设备的连接正在使用中。',
    auth: '设备拒绝了服务器保存的 AMT 凭据。',
    unreachable: '连不上设备。',
    disabled: '这台设备未启用此功能。',
    denied: '没有连接权限，或登录已过期。',
    kicked: '连接已被管理员断开。',
    timeout: '连接超时。',
    error: '连接已中断，请重试。',
});

const wsReasons = new Map([
    [4401, 'denied'], [4403, 'auth'], [4408, 'timeout'], [4409, 'busy'],
    [4410, 'disabled'], [4422, 'unreachable'], [4423, 'kicked'], [1000, 'user'], [1001, 'user'], [1011, 'error'],
]);

const apiReasons = new Map([
    ['unauthenticated', 'denied'], ['forbidden', 'denied'], ['setup_required', 'denied'],
    ['csrf', 'denied'], ['not_found', 'denied'], ['host_not_allowed', 'denied'], ['busy', 'busy'],
    ['device_unreachable', 'unreachable'], ['amt_auth_failed', 'auth'],
    ['not_available', 'disabled'],
]);

const statusReasons = new Map([[401, 'denied'], [403, 'denied'], [409, 'busy']]);

function requestOptions(signal) {
    return { cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal };
}

async function connectionTicket(deviceId, kind, signal) {
    const options = requestOptions(signal);
    const session = await fetch('/api/session', options);
    if (!session.ok) return { reason: statusReasons.get(session.status) ?? 'error' };
    const { csrfToken } = await session.json();
    if (typeof csrfToken !== 'string') return { reason: 'error' };

    const response = await fetch('/api/stream-tickets', {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ deviceId, kind }),
    });
    if (!response.ok) {
        const result = await response.json().catch(() => null);
        return { reason: apiReasons.get(result?.error) ?? statusReasons.get(response.status) ?? 'error', message: result?.message };
    }
    const result = await response.json();
    if (typeof result.ticket !== 'string' || !result.ticket) return { reason: 'error' };
    return { ticket: result.ticket, expiresAt: Date.parse(result.expiresAt) };
}

function notify(callback, ...args) {
    try {
        callback(...args);
    } catch (error) {
        globalThis.reportError?.(error);
    }
}

export function openStream({ deviceId, kind, onReady, onBytes, onClose, extraStats }) {
    const requests = new AbortController();
    const states = new Set();
    const stats = new Set();
    let statsTimer;
    let connectTimer;
    let state = 'connecting';
    let closeInfo;
    let socket;
    let ready = false;
    let connectedAt;
    let closedAt;
    let bytesIn = 0;
    let bytesOut = 0;

    function emitState(next, info) {
        state = next;
        for (const callback of [...states]) {
            if (state !== next) break;
            if (states.has(callback)) notify(callback, next, info);
        }
    }

    function finish(reason, message) {
        if (state === 'closed') return;
        closeInfo = Object.freeze({
            reason,
            message: typeof message === 'string' && message ? message : messages[reason],
        });
        closedAt = performance.now();
        clearTimeout(connectTimer);
        clearInterval(statsTimer);
        statsTimer = undefined;
        requests.abort();
        if (socket) {
            socket.onopen = null;
            socket.onmessage = null;
            socket.onclose = null;
            if (socket.readyState < 2) socket.close(reason === 'user' ? 1000 : reason === 'timeout' ? 4408 : 4500);
            socket = undefined;
        }
        onClose?.();
        emitState('closed', closeInfo);
        states.clear();
        stats.clear();
    }

    function readStats() {
        return {
            connectedMs: connectedAt === undefined ? 0 : Math.round((closedAt ?? performance.now()) - connectedAt),
            bytesIn,
            bytesOut,
            ...extraStats?.(),
        };
    }

    function send(payload) {
        if (socket?.readyState !== 1) return false;
        try {
            socket.send(payload);
        } catch {
            finish('error');
            return false;
        }
        if (typeof payload !== 'string') bytesOut += payload.byteLength;
        return true;
    }

    function receive({ data }) {
        if (state === 'closed') return;
        try {
            if (typeof data !== 'string') {
                if (!ready || !(data instanceof ArrayBuffer)) throw new Error('流数据格式错误');
                bytesIn += data.byteLength;
                onBytes(new Uint8Array(data));
                return;
            }
            if (data.length > 2048) throw new Error('流控制消息过大');
            const control = JSON.parse(data);
            if (control.state === 'consent' && kind === 'desktop' && !ready) {
                clearTimeout(connectTimer);
                // 设备拒绝一组同意码时，中继会再次通知，界面可以继续等待下一组。
                emitState('consent');
                return;
            }
            if (control.state === 'ready' && !ready) {
                ready = true;
                clearTimeout(connectTimer);
                connectTimer = setTimeout(() => finish('timeout'), 25000);
                if (state === 'consent') emitState('connecting');
                if (state !== 'closed') onReady();
                return;
            }
            throw new Error('流控制消息无效');
        } catch {
            finish('error', '设备返回的数据格式有误，连接已断开。');
        }
    }

    async function rejectedHandshake(expiresAt) {
        // 浏览器没有 WebSocket 握手的 HTTP 状态码，只复核现有会话，不再申请票据。
        try {
            const response = await fetch('/api/session', requestOptions(requests.signal));
            if ([401, 403].includes(response.status)) return finish('denied');
            if (response.ok) {
                const { user } = await response.json();
                if (user && (!['admin', 'operator'].includes(user.role) || user.mustEnrollTotp || user.mustChangePassword)) {
                    return finish('denied');
                }
            }
        } catch {}
        finish(Date.now() >= expiresAt ? 'timeout' : 'error');
    }

    async function connect() {
        if (state === 'closed') return;
        // 桌面开始前可能有两次各自完成 Digest 的 WS-Man 同意请求。
        connectTimer = setTimeout(() => finish('timeout'), kind === 'desktop' ? 75000 : 25000);
        try {
            const result = await connectionTicket(deviceId, kind, requests.signal);
            if (state === 'closed') return;
            if (result.reason) return finish(result.reason, result.message);
            const url = new URL('/api/stream', globalThis.location.href);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            url.searchParams.set('ticket', result.ticket);
            socket = new WebSocket(url);
            socket.binaryType = 'arraybuffer';
            let opened = false;
            socket.onopen = () => { opened = true; };
            socket.onmessage = receive;
            socket.onclose = event => {
                const reason = wsReasons.get(event.code);
                if (reason) finish(reason, event.reason);
                else if (!opened && !ready && event.code === 1006) void rejectedHandshake(result.expiresAt);
                else finish('error');
            };
        } catch {
            finish('error', '连不上跳板机。');
        }
    }

    queueMicrotask(connect);
    return {
        get state() { return state; },
        get bufferedAmount() { return socket?.bufferedAmount ?? 0; },
        onState(callback) {
            const subscriber = (next, info) => callback(next, info);
            if (state !== 'closed') states.add(subscriber);
            notify(subscriber, state, closeInfo);
            return () => states.delete(subscriber);
        },
        onStats(callback) {
            const subscriber = snapshot => callback(snapshot);
            notify(subscriber, readStats());
            if (state !== 'closed') {
                stats.add(subscriber);
                statsTimer ??= setInterval(() => {
                    const snapshot = readStats();
                    for (const cb of stats) notify(cb, { ...snapshot });
                }, 1000);
            }
            return () => {
                stats.delete(subscriber);
                if (stats.size === 0) {
                    clearInterval(statsTimer);
                    statsTimer = undefined;
                }
            };
        },
        submitConsentCode(code) {
            if (state === 'consent' && typeof code === 'string' && /^\d{6}$/.test(code)) {
                send(JSON.stringify({ consentCode: code }));
            }
        },
        connected() {
            if (!ready || state !== 'connecting') return;
            clearTimeout(connectTimer);
            connectedAt = performance.now();
            emitState('connected');
        },
        send,
        close() { finish('user'); },
        fail(message) { finish('error', message); },
    };
}
