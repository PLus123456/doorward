import { LEGACY_PANELS, validateLegacyRequest } from './legacy-parameters.mjs';
import { bindLegacyEvents } from './legacy-events.mjs';
import { createLegacyComm, parseStorageListing, validStoragePath } from './legacy-transport.mjs';

const { fields, value: request } = validateLegacyRequest(new URLSearchParams(location.search));
const panel = request.panel ?? 8;
const eventPrefix = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('') + ':';

function showStatus(message) {
  document.getElementById('id_messageviewstr').textContent = message;
  window.go(100, 1);
}

function finishLoad() {
  queueMicrotask(() => {
    if (window.currentView === 100 || window.amtversion === 0 || window.amtstack?.GetPendingActions() !== 0) return;
    for (const placeholder of document.querySelectorAll('[data-legacy-loading]')) {
      placeholder.textContent = '没有读到此面板的设置。';
      placeholder.removeAttribute('data-legacy-loading');
    }
  });
}

window.legacyPage = Object.freeze({
  panel,
  allowsPanel: (candidate) => (request.embed ? candidate === panel : LEGACY_PANELS.includes(candidate)),
  showStatus,
  finishLoad,
  parseStorageListing,
  validStoragePath,
  eventPrefix,
});
window.CreateWsmanComm = () => createLegacyComm({
  deviceId: request.deviceId,
  origin: location.origin,
  onClosed: (message) => {
    window.disconnect();
    showStatus(message);
  },
});

document.documentElement.classList.toggle('legacy-embedded', request.embed);
document.documentElement.classList.remove('legacy-loading');
if (Object.keys(fields).length) {
  showStatus('高级控制台参数无效。');
} else if (request.deviceId === null) {
  showStatus('请从设备的「高级」栏目选择面板。');
} else {
  bindLegacyEvents(eventPrefix, window.legacyStaticHandlers);
  window.startup();
  window.connect();
  window.addEventListener('pagehide', () => window.wsstack?.comm.CancelAllQueries(999));
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) showStatus('高级控制台已断开。请重新打开此面板。');
  });
}
