import sdk from '../index.js';

const byId = id => document.getElementById(id);
const accessStatus = byId('access-status');
const workspace = byId('workspace');
const deviceSelect = byId('device');
const accessPanel = byId('access-panel');
const loginForm = byId('login-form');
const totpForm = byId('totp-form');
const changePasswordForm = byId('change-password-form');
const totpSetup = byId('totp-setup');
const setupButton = byId('totp-setup-button');
const setupForm = byId('totp-setup-form');
const availableForms = [loginForm, totpForm, changePasswordForm, totpSetup];
const consentForm = byId('consent-form');
const canvas = byId('desktop-canvas');
const terminalView = byId('terminal-view');
const quality = byId('desktop-quality');
const viewOnly = byId('view-only');
const closeButtons = { desktop: byId('close-desktop'), terminal: byId('close-terminal'), media: byId('close-media') };
const openButtons = { desktop: byId('connect-desktop'), terminal: byId('connect-terminal'), media: byId('mount-media') };
const kinds = Object.keys(closeButtons);
const flows = {};
let session;

byId('http-warning').hidden = location.protocol === 'https:';

async function request(path, method = 'GET', body) {
    const headers = {};
    if (session && method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
    });
    if (response.status === 204) return;
    const result = await response.json();
    if (!response.ok) {
        const error = new Error(result.message || '请求失败，请重试。');
        error.code = result.error;
        throw error;
    }
    return result;
}

function showForm(form) {
    for (const item of availableForms) item.hidden = item !== form;
    accessPanel.hidden = !form;
}

function showError(error) {
    accessStatus.textContent = error instanceof TypeError ? '连不上跳板机。' : error.message;
}

function closeAll() {
    for (const flow of Object.values(flows)) flow.close();
}

function clearSetup() {
    setupForm.reset();
    setupForm.hidden = true;
    setupButton.hidden = false;
    byId('setup-secret').textContent = '';
}

function clearRecovery() {
    byId('recovery-panel').hidden = true;
    byId('recovery-codes').textContent = '';
}

function signedOut() {
    closeAll();
    session = undefined;
    workspace.hidden = true;
    byId('logout').hidden = true;
    clearSetup();
    clearRecovery();
    showForm(loginForm);
    accessStatus.textContent = '登录后请选择要连接的设备。';
}

async function refreshAccess() {
    try {
        session = await request('/api/session');
    } catch (error) {
        signedOut();
        if (error.code !== 'unauthenticated') showError(error);
        return;
    }
    byId('logout').hidden = false;
    const { user } = session;
    accessStatus.textContent = `已登录为 ${user.displayName || user.username}`;
    if (user.mustChangePassword) { showForm(changePasswordForm); return; }
    if (user.mustEnrollTotp) { showForm(totpSetup); return; }
    showForm();
    workspace.hidden = false;
    await loadDevices();
}

function renderButtons() {
    const allowed = session?.user.role !== 'viewer' && !!deviceSelect.value;
    for (const kind of kinds) {
        const active = !!flows[kind];
        openButtons[kind].disabled = !allowed || active;
        closeButtons[kind].disabled = !active;
    }
    const desktopConnected = flows.desktop?.state === 'connected';
    byId('send-cad').disabled = !desktopConnected || viewOnly.checked;
    byId('save-screenshot').disabled = !desktopConnected;
    byId('send-interrupt').disabled = flows.terminal?.state !== 'connected';
}

async function loadDevices() {
    const previous = deviceSelect.value || new URL(location.href).searchParams.get('device');
    const devices = await request('/api/devices');
    deviceSelect.replaceChildren(...devices.map(device => new Option(device.name, device.id)));
    if (devices.some(device => device.id === previous)) deviceSelect.value = previous;
    else closeAll();
    if (!devices.length) accessStatus.textContent = '还没有设备。';
    else if (session.user.role === 'viewer') accessStatus.textContent = '此账号需要操作员或管理员权限才能连接。';
    else accessStatus.textContent = `已登录为 ${session.user.displayName || session.user.username}`;
    renderButtons();
}

function submit(form, process) {
    form.addEventListener('submit', async event => {
        event.preventDefault();
        const button = form.querySelector('[type="submit"]');
        if (button.disabled) return;
        button.disabled = true;
        try { await process(); }
        catch (error) { showError(error); }
        finally { button.disabled = false; }
    });
}

submit(loginForm, async () => {
    const username = byId('username').value;
    const password = byId('password').value;
    byId('password').value = '';
    const result = await request('/api/auth/login', 'POST', { username, password });
    if (result.next === 'totp') {
        showForm(totpForm);
        byId('login-code').focus();
        accessStatus.textContent = '请完成两步验证。';
    } else await refreshAccess();
});

submit(totpForm, async () => {
    const input = byId('login-code');
    const value = input.value.trim();
    input.value = '';
    await request('/api/auth/totp', 'POST', /^\d{6}$/.test(value) ? { code: value } : { recoveryCode: value });
    await refreshAccess();
});

submit(changePasswordForm, async () => {
    const current = byId('current-password').value;
    const next = byId('new-password').value;
    byId('current-password').value = byId('new-password').value = '';
    await request('/api/account/password', 'POST', { current, next });
    await refreshAccess();
});

setupButton.addEventListener('click', async () => {
    setupButton.disabled = true;
    try {
        const setup = await request('/api/account/totp/setup', 'POST');
        byId('setup-secret').textContent = setup.secret;
        setupButton.hidden = true;
        setupForm.hidden = false;
        byId('setup-code').focus();
    } catch (error) { showError(error); }
    finally { setupButton.disabled = false; }
});

submit(setupForm, async () => {
    const { recoveryCodes } = await request('/api/account/totp/enable', 'POST', { code: byId('setup-code').value });
    byId('recovery-codes').textContent = recoveryCodes.join('\n');
    byId('recovery-panel').hidden = false;
    clearSetup();
    await refreshAccess();
});

byId('dismiss-recovery').addEventListener('click', clearRecovery);
byId('logout').addEventListener('click', async () => {
    try { await request('/api/auth/logout', 'POST'); signedOut(); }
    catch (error) { showError(error); }
});
byId('reload-devices').addEventListener('click', () => { void loadDevices().catch(showError); });
deviceSelect.addEventListener('change', closeAll);
window.addEventListener('pagehide', closeAll);

function formatStats(stats) {
    const size = value => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(value / 1024);
    const fields = [`${Math.floor(stats.connectedMs / 1000)} 秒`, `收 ${size(stats.bytesIn)} KB`, `发 ${size(stats.bytesOut)} KB`];
    if (stats.width && stats.height) fields.splice(1, 0, `${stats.width} × ${stats.height}`);
    if ('reads' in stats) fields.push(`读了 ${stats.reads} 次`);
    return fields.join(' · ');
}

function monitor(kind, flow) {
    flows[kind] = flow;
    const status = byId(`${kind}-status`);
    const stats = byId(`${kind}-stats`);
    flow.onState((state, info) => {
        const previousState = status.dataset.state;
        status.dataset.state = state;
        if (state === 'connecting') status.textContent = '正在连接…';
        if (state === 'consent') status.textContent = previousState === 'consent' ? '同意码未通过，请重新输入。' : '等待用户确认';
        if (state === 'connected') status.textContent = '已连接';
        if (state === 'closed') {
            delete flows[kind];
            stats.textContent = '';
            status.textContent = info.message;
        }
        if (kind === 'desktop') {
            consentForm.hidden = state !== 'consent';
            if (state === 'consent') byId('consent-code').focus();
            else consentForm.reset();
        }
        if (kind === 'terminal' && state === 'connected') flow.focus();
        renderButtons();
    });
    flow.onStats(value => {
        if (flow.state === 'connected') stats.textContent = formatStats(value);
    });
}

openButtons.desktop.addEventListener('click', () => {
    monitor('desktop', sdk.openDesktop({ deviceId: deviceSelect.value, canvas, quality: quality.value, viewOnly: viewOnly.checked }));
});
openButtons.terminal.addEventListener('click', () => {
    monitor('terminal', sdk.openTerminal({ deviceId: deviceSelect.value, container: terminalView }));
});
for (const kind of kinds) closeButtons[kind].addEventListener('click', () => flows[kind]?.close());
byId('media-form').addEventListener('submit', event => {
    event.preventDefault();
    if (openButtons.media.disabled) return;
    const cdrom = byId('cdrom').files[0];
    const floppy = byId('floppy').files[0];
    monitor('media', sdk.mountMedia({ deviceId: deviceSelect.value, cdrom, floppy }));
});
consentForm.addEventListener('submit', event => {
    event.preventDefault();
    const input = byId('consent-code');
    flows.desktop?.submitConsentCode(input.value);
    input.value = '';
});
byId('cancel-consent').addEventListener('click', () => flows.desktop?.cancelConsent());
quality.addEventListener('change', () => flows.desktop?.setQuality(quality.value));
viewOnly.addEventListener('change', () => {
    flows.desktop?.setViewOnly(viewOnly.checked);
    renderButtons();
});
byId('send-cad').addEventListener('click', () => flows.desktop?.sendCtrlAltDel());
byId('send-interrupt').addEventListener('click', () => flows.terminal?.sendKeys('ctrl+c'));
byId('save-screenshot').addEventListener('click', async () => {
    try {
        const image = await flows.desktop?.screenshot();
        if (!image) return;
        const url = URL.createObjectURL(image);
        const link = document.createElement('a');
        link.href = url;
        link.download = '远程桌面.png';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { showError(error); }
});

void refreshAccess().catch(showError);
