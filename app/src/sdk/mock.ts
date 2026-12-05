import type {
  AmtSdk,
  CloseInfo,
  DesktopQuality,
  DesktopSession,
  KeyCombo,
  LinkState,
  LinkStats,
  MediaSession,
  TerminalSession,
  Unsubscribe,
} from '@contract';

console.info('AMT_MOCK_BUILD');

function getMockScenario(): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get('mock');
}

const PALETTES: Record<DesktopQuality, string[]> = {
  color64k: ['#0F766E', '#2DD4BF', '#4ADE80', '#FBBF24', '#F87171', '#60A5FA', '#A78BFA', '#E8EAED'],
  color256: ['#008080', '#00C0C0', '#00C000', '#C0C000', '#C00000', '#0000C0', '#800080', '#C0C0C0'],
  gray: ['#FFFFFF', '#DADADA', '#B5B5B5', '#909090', '#6B6B6B', '#464646', '#222222', '#000000'],
};

const QUALITY_TEXT: Record<DesktopQuality, string> = {
  color64k: '64k 色',
  color256: '256 色',
  gray: '灰度',
};

function drawDesktopFrame(
  canvas: HTMLCanvasElement,
  deviceId: string,
  quality: DesktopQuality,
  viewOnly: boolean,
  lastAction: string,
): void {
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    ctx = null;
  }
  if (!ctx) return;

  const w = canvas.width || 1280;
  const h = canvas.height || 720;
  const bars = PALETTES[quality];
  const barW = w / bars.length;

  for (let i = 0; i < bars.length; i++) {
    ctx.fillStyle = bars[i];
    ctx.fillRect(i * barW, 0, Math.ceil(barW), h - 140);
  }

  // 底部信息条
  ctx.fillStyle = '#171A1F';
  ctx.fillRect(0, h - 140, w, 140);

  // 中央时间卡片
  ctx.fillStyle = 'rgba(23, 26, 31, 0.85)';
  ctx.fillRect(w / 2 - 260, h / 2 - 110, 520, 150);

  ctx.fillStyle = '#E8EAED';
  ctx.font = 'bold 34px ui-monospace, monospace';
  ctx.textAlign = 'center';
  const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  ctx.fillText(nowStr, w / 2, h / 2 - 35);

  ctx.fillStyle = '#B4B9C2';
  ctx.font = '18px sans-serif';
  ctx.fillText(
    `远程桌面模拟画面 · 设备 ${deviceId} · ${QUALITY_TEXT[quality]}${viewOnly ? ' · 只看' : ''}`,
    w / 2,
    h / 2 + 12,
  );

  // 底部按键反馈
  ctx.textAlign = 'left';
  ctx.fillStyle = '#2DD4BF';
  ctx.font = '16px ui-monospace, monospace';
  ctx.fillText(`画质: ${QUALITY_TEXT[quality]} (${quality})   只看模式: ${viewOnly ? '开' : '关'}`, 32, h - 86);

  ctx.fillStyle = '#E8EAED';
  ctx.font = '18px ui-monospace, monospace';
  ctx.fillText(`最近按键: ${lastAction || '（暂无）'}`, 32, h - 44);
}

export const mockSdk: AmtSdk = {
  openDesktop(opts): DesktopSession {
    let state: LinkState = 'connecting';
    let closeInfo: CloseInfo | undefined;
    let quality: DesktopQuality = opts.quality ?? 'color64k';
    let viewOnly = Boolean(opts.viewOnly);
    let lastAction = '';
    let connectedMs = 0;
    let bytesIn = 0;
    let bytesOut = 0;

    const stateListeners = new Set<(s: LinkState, info?: CloseInfo) => void>();
    const statsListeners = new Set<(s: LinkStats & { width: number; height: number }) => void>();

    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let consentTimer: ReturnType<typeof setTimeout> | null = null;
    let drawTimer: ReturnType<typeof setInterval> | null = null;
    let statsTimer: ReturnType<typeof setInterval> | null = null;

    const handleCanvasKey = (ev: KeyboardEvent) => {
      if (state !== 'connected' || viewOnly) return;
      lastAction = ev.key;
      bytesOut += 16;
      drawDesktopFrame(opts.canvas, opts.deviceId, quality, viewOnly, lastAction);
    };

    const cleanup = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (consentTimer) {
        clearTimeout(consentTimer);
        consentTimer = null;
      }
      if (drawTimer) {
        clearInterval(drawTimer);
        drawTimer = null;
      }
      if (statsTimer) {
        clearInterval(statsTimer);
        statsTimer = null;
      }
      opts.canvas.removeEventListener('keydown', handleCanvasKey);
    };

    const emitState = (next: LinkState, info?: CloseInfo) => {
      state = next;
      closeInfo = info;
      for (const cb of stateListeners) {
        cb(state, closeInfo);
      }
    };

    const enterConnected = () => {
      if (state === 'closed') return;
      opts.canvas.width = 1280;
      opts.canvas.height = 720;
      opts.canvas.addEventListener('keydown', handleCanvasKey);
      emitState('connected');
      drawDesktopFrame(opts.canvas, opts.deviceId, quality, viewOnly, lastAction);

      drawTimer = setInterval(() => {
        if (state === 'connected') {
          drawDesktopFrame(opts.canvas, opts.deviceId, quality, viewOnly, lastAction);
        }
      }, 500);

      statsTimer = setInterval(() => {
        if (state !== 'connected') return;
        connectedMs += 1000;
        bytesIn += 28672;
        bytesOut += 1024;
        for (const cb of statsListeners) {
          cb({
            connectedMs,
            bytesIn,
            bytesOut,
            width: 1280,
            height: 720,
          });
        }
      }, 1000);
    };

    const scenario = getMockScenario();
    connectTimer = setTimeout(() => {
      if (state !== 'connecting') return;
      if (scenario === 'busy') {
        cleanup();
        emitState('closed', {
          reason: 'busy',
          message: '另一位用户正在使用这台设备的远程桌面。',
        });
      } else if (scenario === 'auth') {
        cleanup();
        emitState('closed', {
          reason: 'auth',
          message: 'AMT 账号或密码不对，请检查设备设置。',
        });
      } else if (scenario === 'unreachable') {
        cleanup();
        emitState('closed', {
          reason: 'unreachable',
          message: '连不上这台设备，请检查网络或电源。',
        });
      } else if (scenario === 'consent') {
        emitState('consent');
      } else {
        enterConnected();
      }
    }, 800);

    return {
      get state() {
        return state;
      },
      get quality() {
        return quality;
      },
      get viewOnly() {
        return viewOnly;
      },
      onState(cb): Unsubscribe {
        stateListeners.add(cb);
        cb(state, closeInfo);
        return () => {
          stateListeners.delete(cb);
        };
      },
      onStats(cb): Unsubscribe {
        statsListeners.add(cb);
        return () => {
          statsListeners.delete(cb);
        };
      },
      submitConsentCode(code: string) {
        if (state !== 'consent') return;
        const trimmed = code.trim();
        if (trimmed === '000000' || !/^\d{6}$/.test(trimmed)) {
          cleanup();
          emitState('closed', {
            reason: 'auth',
            message: '验证码不对。',
          });
          return;
        }
        consentTimer = setTimeout(() => {
          enterConnected();
        }, 400);
      },
      cancelConsent() {
        if (state !== 'consent') return;
        cleanup();
        emitState('closed', {
          reason: 'user',
          message: '已取消。',
        });
      },
      sendCtrlAltDel() {
        if (state !== 'connected') return;
        lastAction = 'Ctrl+Alt+Del';
        bytesOut += 64;
        drawDesktopFrame(opts.canvas, opts.deviceId, quality, viewOnly, lastAction);
      },
      sendKeys(combo: KeyCombo) {
        if (state !== 'connected') return;
        lastAction = combo;
        bytesOut += 32;
        drawDesktopFrame(opts.canvas, opts.deviceId, quality, viewOnly, lastAction);
      },
      typeText(text: string) {
        if (state !== 'connected') return;
        lastAction = `输入文字（${text.length} 字）`;
        bytesOut += text.length * 16;
        drawDesktopFrame(opts.canvas, opts.deviceId, quality, viewOnly, lastAction);
      },
      setQuality(q: DesktopQuality) {
        quality = q;
        if (state === 'connected') {
          drawDesktopFrame(opts.canvas, opts.deviceId, quality, viewOnly, lastAction);
        }
      },
      setViewOnly(v: boolean) {
        viewOnly = v;
        if (state === 'connected') {
          drawDesktopFrame(opts.canvas, opts.deviceId, quality, viewOnly, lastAction);
        }
      },
      screenshot(): Promise<Blob> {
        return new Promise((resolve) => {
          if (typeof opts.canvas.toBlob === 'function') {
            try {
              opts.canvas.toBlob((blob) => {
                resolve(blob ?? new Blob(['mock-png'], { type: 'image/png' }));
              }, 'image/png');
              return;
            } catch {
              // 测试环境可能未完整实现 canvas.toBlob，回退为空白 PNG Blob
            }
          }
          resolve(new Blob(['mock-png'], { type: 'image/png' }));
        });
      },
      close() {
        const wasClosed = state === 'closed';
        cleanup();
        console.info('[mock-sdk] desktop closed', opts.deviceId);
        if (!wasClosed) {
          emitState('closed', {
            reason: 'user',
            message: '已断开。',
          });
        }
      },
    };
  },

  openTerminal(opts): TerminalSession {
    let state: LinkState = 'connecting';
    let closeInfo: CloseInfo | undefined;
    let connectedMs = 0;
    let bytesIn = 0;
    let bytesOut = 0;
    let buffer = `AMT 串口终端 · 设备 ${opts.deviceId} (mock)\nLinux ttyS0 (115200 8N1)\n\nlab login: `;

    const stateListeners = new Set<(s: LinkState, info?: CloseInfo) => void>();
    const statsListeners = new Set<(s: LinkStats) => void>();

    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let statsTimer: ReturnType<typeof setInterval> | null = null;
    let preEl: HTMLPreElement | null = null;

    const renderTerminal = () => {
      if (!preEl) return;
      preEl.textContent = `${buffer}_`;
    };

    const appendText = (text: string) => {
      buffer += text;
      if (buffer.length > 4000) {
        buffer = buffer.slice(buffer.length - 4000);
      }
      bytesOut += text.length;
      renderTerminal();
    };

    const handleContainerKey = (ev: KeyboardEvent) => {
      if (state !== 'connected') return;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        appendText('\nlab login: ');
      } else if (ev.key === 'Backspace') {
        ev.preventDefault();
        if (buffer.length > 0 && !buffer.endsWith('\n')) {
          buffer = buffer.slice(0, -1);
          renderTerminal();
        }
      } else if (ev.ctrlKey && ev.key.toLowerCase() === 'c') {
        ev.preventDefault();
        appendText('^C\nlab login: ');
      } else if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        appendText(ev.key);
      }
    };

    const cleanup = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (statsTimer) {
        clearInterval(statsTimer);
        statsTimer = null;
      }
      opts.container.removeEventListener('keydown', handleContainerKey);
    };

    const emitState = (next: LinkState, info?: CloseInfo) => {
      state = next;
      closeInfo = info;
      for (const cb of stateListeners) {
        cb(state, closeInfo);
      }
    };

    const enterConnected = () => {
      if (state === 'closed') return;
      if (opts.container.tabIndex < 0) {
        opts.container.tabIndex = 0;
      }
      opts.container.innerHTML = '';
      preEl = document.createElement('pre');
      preEl.style.margin = '0';
      preEl.style.fontFamily = 'var(--font-mono, monospace)';
      preEl.style.fontSize = '13px';
      preEl.style.lineHeight = '1.5';
      preEl.style.color = '#E8EAED';
      preEl.style.whiteSpace = 'pre-wrap';
      preEl.style.wordBreak = 'break-all';
      opts.container.appendChild(preEl);
      opts.container.addEventListener('keydown', handleContainerKey);
      renderTerminal();
      emitState('connected');

      statsTimer = setInterval(() => {
        if (state !== 'connected') return;
        connectedMs += 1000;
        bytesIn += 128;
        bytesOut += 32;
        for (const cb of statsListeners) {
          cb({ connectedMs, bytesIn, bytesOut });
        }
      }, 1000);
    };

    const scenario = getMockScenario();
    connectTimer = setTimeout(() => {
      if (state !== 'connecting') return;
      if (scenario === 'busy') {
        cleanup();
        emitState('closed', {
          reason: 'busy',
          message: '另一位用户正在使用这台设备的串口终端。',
        });
      } else if (scenario === 'auth') {
        cleanup();
        emitState('closed', {
          reason: 'auth',
          message: 'AMT 账号或密码不对，请检查设备设置。',
        });
      } else if (scenario === 'unreachable') {
        cleanup();
        emitState('closed', {
          reason: 'unreachable',
          message: '连不上这台设备，请检查网络或电源。',
        });
      } else {
        enterConnected();
      }
    }, 500);

    return {
      get state() {
        return state;
      },
      onState(cb): Unsubscribe {
        stateListeners.add(cb);
        cb(state, closeInfo);
        return () => {
          stateListeners.delete(cb);
        };
      },
      onStats(cb): Unsubscribe {
        statsListeners.add(cb);
        return () => {
          statsListeners.delete(cb);
        };
      },
      sendKeys(combo: KeyCombo) {
        if (state !== 'connected') return;
        if (combo === 'ctrl+c') {
          appendText('^C\nlab login: ');
        } else if (combo === 'enter') {
          appendText('\nlab login: ');
        } else {
          appendText(`[${combo}]`);
        }
      },
      typeText(text: string) {
        if (state !== 'connected') return;
        appendText(text);
      },
      focus() {
        opts.container.focus();
      },
      close() {
        const wasClosed = state === 'closed';
        cleanup();
        console.info('[mock-sdk] terminal closed', opts.deviceId);
        if (!wasClosed) {
          emitState('closed', {
            reason: 'user',
            message: '已断开。',
          });
        }
      },
    };
  },

  mountMedia(opts): MediaSession {
    let state: LinkState = 'connected';
    let closeInfo: CloseInfo | undefined;
    let connectedMs = 0;
    let bytesIn = 0;
    let bytesOut = 0;
    let reads = 0;

    const stateListeners = new Set<(s: LinkState, info?: CloseInfo) => void>();
    const statsListeners = new Set<(s: LinkStats & { reads: number }) => void>();

    const statsTimer = setInterval(() => {
      if (state !== 'connected') return;
      connectedMs += 2000;
      reads += 1;
      bytesIn += 512;
      bytesOut += 65536;
      for (const cb of statsListeners) {
        cb({
          connectedMs,
          bytesIn,
          bytesOut,
          reads,
        });
      }
    }, 2000);

    const emitState = (next: LinkState, info?: CloseInfo) => {
      state = next;
      closeInfo = info;
      for (const cb of stateListeners) {
        cb(state, closeInfo);
      }
    };

    return {
      get state() {
        return state;
      },
      onState(cb): Unsubscribe {
        stateListeners.add(cb);
        cb(state, closeInfo);
        return () => {
          stateListeners.delete(cb);
        };
      },
      onStats(cb): Unsubscribe {
        statsListeners.add(cb);
        return () => {
          statsListeners.delete(cb);
        };
      },
      close() {
        const wasClosed = state === 'closed';
        clearInterval(statsTimer);
        console.info('[mock-sdk] media closed', opts.deviceId);
        if (!wasClosed) {
          emitState('closed', {
            reason: 'user',
            message: '已卸载。',
          });
        }
      },
    };
  },
};
