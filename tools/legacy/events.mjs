const eventTypes = [
  'click', 'dblclick', 'change', 'input', 'keyup', 'keypress', 'keydown',
  'dragstart', 'dragend', 'dragenter', 'dragleave', 'dragover', 'drop',
];

// 动态控件可以调用这些上游界面函数，参数限于数据、事件和控件本身。
const actions = new Set(`
  AddDefenseFilter AddDefenseFilterUpdate AddDefensePolicy AddDefensePolicyUpdate
  AddRemoteAccessProxy AddRemoteAccessProxyUpdate AddRemoteAccessServer AddRemoteAccessServerUpdate
  AddWatchdog AddWatchdogUpdate DownloadFromStorage GenerateWatchdogGuid PullAlarms PullCertificates
  PullEventSubscriptions PullRemoteAccess PullStorage PullSystemDefense PullSystemStatus PullUserInfo
  PullWatchdog RemoveAllAlarms SetStorageName UploadToStorage addCertButton addCertButtonUpdate
  addFilterButton addWatchdogAction addWatchdogActionUpdate changeAccountButton changeAccountStateButton
  changeDefaultPolicy deleteWatchdogActions downloadAuthCert downloadCert downloadCertCrl
  edInputChg editEnvironmentDetection editEnvironmentDetectionAdd editEnvironmentDetectionRemove
  editMpsPolicy editMpsPolicyUpdate editUserInitiatedCira issueCertButton issueCertButtonUpdate
  newAccountButton newSubscriptionButton newSubscriptionUpdate numbersOnly removeFilterButton
  script_faddblock script_fonclick script_fondragend script_fondragenter script_fondragleave
  script_fondragstart script_fondrop script_foneditclick showAddAlarm showAlertDetails showCertDetails
  showEditDnsDlg showEditNameDlg showFilterDetails showIPSetupDlg showIPv6AddrDlg showIPv6StateDlg
  showKeyPairDetails showLinkPolicyDlg showPingActionDlg showPolicyDetails showProxyDetails
  showServerDetails showSetTlsSecurityDlg showSetTlsSecurityDlgUpdate showStorageDetails
  showSubscriptionDetails showUefiWifiCoExDlg showUserDetails showWatchdogDetails showWifiDetails
  showWifiNewProfile showWifiStateDlg showWifiSyncDlg toggleAccountButton updateAccountDialog wifiRemoveButton
`.trim().split(/\s+/));

function argumentsFor(source, event, element) {
  const values = [];
  const token = /\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null|event|this)\s*(,|$)/y;
  while (token.lastIndex < source.length) {
    const match = token.exec(source);
    if (!match || (match[2] === ',' && token.lastIndex === source.length)) return null;
    if (match[1] === 'event') values.push(event);
    else if (match[1] === 'this') values.push(element);
    else values.push(JSON.parse(match[1]));
  }
  return values;
}

export function dispatchLegacyAction(source, event, element, target = window) {
  let command = source.trim();
  if (command === 'return (event.charCode == 0 || (event.charCode >= 48 && event.charCode <= 57))') {
    return target.numbersOnly(event);
  }
  const more = /^QV\("morexxx([12])",false\);QV\("morexxx([12])",true\)$/.exec(command);
  if (more) {
    target.QV(`morexxx${more[1]}`, false);
    target.QV(`morexxx${more[2]}`, true);
    return;
  }
  const refresh = command.startsWith('refreshButtons(false);');
  if (refresh) command = command.slice('refreshButtons(false);'.length);
  const refreshUsers = command === 'xxAccountFetch=999;PullUserInfo()';
  if (refreshUsers) command = 'PullUserInfo()';
  const call = /^(?:return\s+)?(\w+)\((.*)\)$/s.exec(command);
  if (!call || !actions.has(call[1])) return;

  let args;
  try {
    args = argumentsFor(call[2], event, element);
  } catch {
    return;
  }
  if (!args || typeof target[call[1]] !== 'function') return;
  if (refresh) target.refreshButtons(false);
  if (refreshUsers) target.xxAccountFetch = 999;
  return target[call[1]](...args);
}

export function bindLegacyEvents(eventPrefix, staticHandlers) {
  for (const type of eventTypes) {
    const staticAttribute = `data-legacy-static-${type}`;
    for (const element of document.querySelectorAll(`[${staticAttribute}]`)) {
      const handler = staticHandlers[Number(element.getAttribute(staticAttribute))];
      element.removeAttribute(staticAttribute);
      element.addEventListener(type, (event) => {
        if (handler.call(element, event) === false) event.preventDefault();
      });
    }

    const dynamicAttribute = `data-legacy-${type}`;
    document.addEventListener(type, (event) => {
      for (const element of event.composedPath()) {
        const value = element.getAttribute?.(dynamicAttribute);
        if (!value?.startsWith(eventPrefix)) continue;
        if (dispatchLegacyAction(value.slice(eventPrefix.length), event, element) === false) event.preventDefault();
        if (event.cancelBubble) break;
      }
    });
  }
}

export function trackLegacyActivity(document, { request = fetch, now = () => performance.now() } = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  let csrfToken;
  let nextReportAt = -Infinity;

  function stop() {
    csrfToken = undefined;
    controller.abort();
  }

  async function report(event) {
    // 只查看浏览器的事件来源，不读取键值、元素内容或其他输入。
    if (!event.isTrusted || !csrfToken || signal.aborted || document.visibilityState !== 'visible') return;
    const time = now();
    if (time < nextReportAt) return;
    nextReportAt = time + 60_000;
    try {
      const response = await request('/api/session/touch', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        headers: { 'X-CSRF-Token': csrfToken },
      });
      if (response.status === 401 || response.status === 403) stop();
    } catch {
      // 暂时无法报告时，等节流间隔后的下一次用户交互。
    }
  }

  for (const type of ['pointerdown', 'wheel', 'keydown']) {
    document.addEventListener(type, report, { capture: true, passive: true, signal });
  }
  return { start: (token) => { csrfToken = token; }, stop };
}
