import { Script } from 'node:vm';

const features = [
  'Mode-WebSite', 'Look-Commander', 'NetworkSettings', 'Wireless', 'Certificates',
  'RemoteAccess', 'SystemDefense', 'AgentPresence', 'EventSubscriptions', 'Alarms',
  'Storage', 'Scripting', 'Scripting-Editor', 'WsmanBrowser', 'FileSaver',
];

// 两个上游电源功能块的结束标记交叉，按功能名而不是栈顶匹配。
export function selectFeatures(source, enabled, { requireAll = true } = {}) {
  const open = new Map();
  const seen = new Set();
  const output = [];
  const marker = /^\s*(?:<!--\s*###(BEGIN|END)###\{([^}]+)\}\s*-->|\/\/\s*###(BEGIN|END)###\{([^}]+)\})\s*$/;
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (line.includes('###BEGIN###') || line.includes('###END###')) {
      const match = marker.exec(line);
      if (!match) throw new Error(`功能标记格式错误，行 ${index + 1}`);
      const edge = match[1] ?? match[3];
      const name = match[2] ?? match[4];
      seen.add(name.replace(/^!/, ''));
      const count = open.get(name) ?? 0;
      if (edge === 'BEGIN') open.set(name, count + 1);
      else if (count > 1) open.set(name, count - 1);
      else if (count === 1) open.delete(name);
      else throw new Error(`功能 ${name} 缺少开始标记，行 ${index + 1}`);
    } else if ([...open.keys()].every((name) => (
      name.startsWith('!') ? !enabled.has(name.slice(1)) : enabled.has(name)
    ))) {
      output.push(line);
    }
  }
  if (open.size) throw new Error(`功能缺少结束标记：${[...open.keys()].join('、')}`);
  if (requireAll) {
    for (const name of enabled) {
      if (!seen.has(name)) throw new Error(`上游没有功能标记 ${name}`);
    }
  }
  return output.join('\n');
}

export function replaceRequired(source, search, replacement) {
  const position = typeof search === 'string' ? source.indexOf(search) : source.search(search);
  if (position < 0) throw new Error(`上游构建锚点已变更：${search}`);
  return source.replace(search, () => replacement);
}

function replaceRegion(source, start, end, replacement = '') {
  const first = source.indexOf(start);
  const following = source.indexOf(end, first + start.length);
  if (first < 0 || following < 0) throw new Error(`上游构建区间已变更：${start.trim()}`);
  return source.slice(0, first) + replacement + source.slice(following);
}

function prepareMarkup(html, hasTheme) {
  html = replaceRequired(html, '<html lang="en"', '<html lang="en" class="legacy-loading"');
  html = replaceRequired(html, '<body onunload=cleanup()>', '<body>');
  html = replaceRequired(html, /    <script type="text\/javascript" src="amt-wsman-ws[^>]+><\/script>\n/, '');
  html = replaceRequired(html, /    <script type="text\/javascript" src="amt-redir-ws[^>]+><\/script>\n/, '');
  html = replaceRequired(html, '    <script type="text/javascript" src="amt-script-0.2.0.js"></script>\n', '');
  const styleSheets = '    <link rel="stylesheet" href="legacy.css">\n'
    + (hasTheme ? '    <link rel="stylesheet" href="legacy-theme.css">\n' : '');
  html = replaceRequired(html, '</head>', `${styleSheets}</head>`);

  html = replaceRequired(html, /^ +<p id="go1".*\n/m, '');
  html = replaceRegion(html, '            <div id="id_mainarea_frame"', '            <div id="id_mainarea_pad"');
  html = replaceRequired(html, / {12}<div id="id_mainarea_pad"[^>]*>\n/,
    '            <div id="id_mainarea_pad" style="padding:8px;overflow-x:hidden">\n'
    + '                <p id="legacy-request-status" role="status" hidden></p>\n');
  html = replaceRegion(html, '                <div id="p0">', '                <div id="p8"');
  html = replaceRequired(html, /            <div id="dialog26"[\s\S]*?^            <\/div>\n/m, '');
  html = replaceRequired(html, 'onchange=showAdvPowerDlgChange()', '');
  return html;
}

function prepareConsole(script) {
  script = replaceRequired(script, 'urlvars = getUrlVars();', '');
  script = replaceRequired(script, /^        function getUrlVars\(\).*\n/m, '');
  script = replaceRequired(script, /^            document\.onkeyup = handleKeyUp;\n            document\.onkeydown = handleKeyDown;\n            document\.onkeypress = handleKeyPress;\n/m, '');
  script = replaceRequired(script, /^        var disconnecturl = null;\n/m, '');
  script = replaceRequired(script, /^        var t, t2, rsepass = null;.*\n/m, '        var t, t2;\n');
  script = replaceRequired(script, /^        var LoadingHtml = .*;\n/m,
    '        var LoadingHtml = \'<div data-legacy-loading style="text-align:center;padding-top:20px">正在读取设置…</div>\';\n');
  script = replaceRegion(script, '        function cleanup() {', '        var connectFunc = null;');
  script = replaceRequired(script, '        function connect(host, port, user, pass, tls, func, functag) {\n            go(0);', '        function connect() {\n            go(legacyPage.panel);');
  script = replaceRequired(script, '            connectFunc = func;\n            connectFuncTag = functag;\n', '');
  script = replaceRequired(script, 'wsstack = WsmanStackCreateService(host, port, user, pass, tls);', 'wsstack = WsmanStackCreateService();');
  script = replaceRequired(script, "            QH('id_TableSysStatus', LoadingHtml);\n", '');
  script = replaceRequired(script, "            QH('id_TableSystemDefense', LoadingHtml);\n",
    "            QH('id_TableSystemDefense', LoadingHtml);\n"
    + "            QH('id_TableSystemStorage', LoadingHtml);\n"
    + "            QH('id_TableEventSubscriptions', LoadingHtml);\n"
    + "            QH('id_TableAlarm', LoadingHtml);\n");
  script = replaceRequired(script, '            cleanup();\n', '');
  script = replaceRequired(script, "            go(101);", "            legacyPage.showStatus('高级控制台已断开。');");
  script = replaceRequired(script, '                PullPowerPolicy();\n', '');
  script = replaceRequired(script, 'if (a == 0) refreshButtons(true);', 'if (a == 0) { refreshButtons(true); legacyPage.finishLoad(); }');
  script = replaceRequired(script, '            applyDesktopSettings();\n', '');
  script = replaceRequired(script, /^        function numbersOnly\(e, x\).*\n/m,
    '        function numbersOnly(e, x) { return e.charCode === 0 || e.charCode === x || (e.charCode >= 48 && e.charCode <= 57); }\n');
  script = replaceRegion(script, '            if (status == 200 || status == 400) {', '                amtversion = parseInt(v.split',
    '            {\n'
    + '                if (amtstack !== stack) return;\n'
    + "                amtlogicalelements = [...(responses?.['CIM_SoftwareIdentity']?.responses ?? [])];\n"
    + "                var setup = responses?.['AMT_SetupAndConfigurationService']?.response;\n"
    + '                if (setup) amtlogicalelements.push(setup);\n'
    + "                var v = String(getInstance(amtlogicalelements, 'AMT')?.VersionString ?? stack.wsman.comm.amtVersion ?? '');\n"
    + "                if (!/^\\d+(?:\\.\\d+){1,3}$/.test(v)) { errcheck(status === 200 ? 601 : status, stack); return; }\n");
  const tail = '            } else {\n                errcheck(status, stack);\n            }\n        }\n\n        // Control the state of all refresh buttons';
  script = replaceRequired(script, tail, '            }\n        }\n\n        // Control the state of all refresh buttons');
  // 只留下高级页面所需的网络查询，移除系统状态页和恢复／擦除开关。
  script = replaceRegion(script, '            amtstack.AMT_TimeSynchronizationService_GetLowAccuracyTimeSynch(processSystemTime);', '            amtstack.BatchEnum(\'\', query, processSystemStatus, true);',
    "            var query = ['*AMT_GeneralSettings', 'AMT_EthernetPortSettings', 'CIM_ElementSettingData', '*AMT_BootCapabilities'];\n"
    + "            if (amtversion > 5) query.push('IPS_IPv6PortSettings');\n");
  script = replaceRegion(script, '            // System Status Table\n', '            // General settings\n',
    "            var gs = amtsysstate['AMT_GeneralSettings']?.response;\n"
    + "            if (!gs) { QH('id_TableNetworkSettingsSpan', '无法读取网络设置。'); return; }\n"
    + "            var mode = getItem(amtlogicalelements, 'CreationClassName', 'AMT_SetupAndConfigurationService')?.ProvisioningMode;\n"
    + "            var systemdefense = mode === 4 ? 9 : 0;\n"
    + "            var hostname = [gs.HostName, gs.DomainName].filter(Boolean).join('.');\n"
    + "            Q('id_computername').textContent = hostname || 'AMT 高级控制台';\n"
    + "            var host = hostname ? EscapeHtml(hostname) : '<i>None</i>';\n"
    + "            var x = '<table class=log1 cellpadding=0 cellspacing=0 style=width:100%;border-radius:8px>';\n"
    + "            x += TableEnd('<div>&nbsp;' + AddRefreshButton('PullSystemStatus(1)')\n"
    + '                + " Changing network settings may cause this page to become unavailable.");\n\n');
  script = replaceRequired(script, 'if (currentView == 0) go(1, 1); // If we are at the loading screen, most to System Status screen', '');
  script = replaceRegion(script, '            // Reset the status after possible KVM removal', '        // Ask to synchronize the Intel AMT clock',
    '            if (amtstack !== stack) return;\n            amtsysstate = responses;\n            updateSystemStatus();\n        }\n\n');
  script = replaceRequired(script, /^ {20}x \+= TableEntry\("Respond to ping".*\n/m,
    '                    const ping = gs.PingResponseEnabled, rmcp = gs.RmcpPingResponseEnabled;\n'
    + '                    const known = [false, true, 0, 1].includes(ping) && [false, true, 0, 1].includes(rmcp);\n'
    + '                    const labels = ["Disabled", "ICMP response", "RMCP response", "ICMP & RMCP response"];\n'
    + '                    const response = known ? labels[Number(ping) + 2 * Number(rmcp)] : "未读到状态";\n'
    + '                    x += TableEntry("Respond to ping", addLinkConditional(response, "showPingActionDlg()", known && xxAccountAdminName));\n');
  script = replaceRequired(script, "amtsysstate['CIM_ElementSettingData'].responses;", "amtsysstate['CIM_ElementSettingData'].responses ?? [];");
  script = replaceRequired(script, "amtsysstate['AMT_BootCapabilities'].response['UEFIWiFiCoExistenceAndProfileShare'] != null", "amtsysstate['AMT_BootCapabilities'].response?.['UEFIWiFiCoExistenceAndProfileShare'] != null");
  script = replaceRequired(script, "if ((amtversion > 5) && (amtsysstate['IPS_IPv6PortSettings'].status == 200)) {",
    "if ((amtversion > 5) && (amtsysstate['IPS_IPv6PortSettings']?.responses?.[y])) {");
  script = replaceRegion(script, '        // Intel AMT Boot Features\n', '        // Intel AMT User Consent\n');
  script = replaceRegion(script, '        function goiFrame(', '        function go(x, force)');
  script = replaceRegion(script, '        function portsFromHost(', '        function addLink(');
  script = replaceRequired(script, "request.open('GET', 'scriptblocks.txt', true);",
    "request.open('GET', new URL('scriptblocks.txt', legacyAssetUrl).href, true);");
  script = replaceRequired(script, "            QV('id_mainarea_frame', false);\n", '');
  script = replaceRequired(script, '        function go(x, force) {', '        function go(x, force) {\n            if (x !== 100 && !legacyPage.allowsPanel(x)) return;');
  script = replaceRequired(script, '        function errcheck(s, stack) {\n            if (wsstack == null || amtstack != stack) return true;',
    '        function errcheck(s, stack) {\n            if (wsstack == null || amtstack != stack) return true;\n'
    + '            if (s === 504) return true; // 适配器已显示这次失败，队列仍可继续。');
  script = replaceRequired(script, /^ {12}console\.log\('wifiepsettinginput'.*\n {12}console\.log\('netAuthProfile'.*\n {12}console\.log\('netAuthSettingsClientCert'.*\n {12}console\.log\('netAuthSettingsServerCaCert'.*\n/m, '');
  script = replaceRequired(script, '        startup();', '');
  return script;
}

function prepareStorage(script) {
  script = replaceRegion(script, '        function OpenFromStorage(', '        function PushToStorage(');
  script = replaceRegion(script, '                var len; // Remove all chars', '                // Display all storage files',
    "                var content = legacyPage.parseStorageListing(data);\n"
    + "                if (!content) { QH('id_TableSystemStorage', '无法读取存储目录。'); return; }\n"
    + "                xxStorage = { content: content };\n"
    + '                xxStorageVendors = [];\n                xxStorageApplications = [];\n\n');
  script = replaceRegion(script, '                        if (kcount == 0)', '                if (xx != \'\') x += xx;',
    '                    }\n                }\n');
  script = replaceRequired(script, '                    var jcount = 0;\n', '');
  script = replaceRequired(script, '                        jcount++;\n                        var kcount = 0;\n', '');
  script = replaceRequired(script, '                            kcount++;\n', '');
  // 列表项只能使用固定存储资源名，设备返回的链接保留为文本。
  script = replaceRequired(script, /^ {28}var handle = .*;$/m,
    "                            var path = i === '' && j === '' ? k : i + '/' + j + '/' + k;\n"
    + '                            if (!legacyPage.validStoragePath(path, true)) continue;\n'
    + '                            var handle = JSON.stringify(path);');
  script = replaceRequired(script, "if (item['link']) { x += addHtmlValue(\"Link\", item['link']); }",
    "if (item['link']) { x += addHtmlValue(\"Link\", EscapeHtml(String(item['link']))); }");
  script = replaceRequired(script, 'setDialogMode(11, "Storage Item", 5, showStorageDetailsEx, x, h);',
    'setDialogMode(11, "Storage Item", h.includes("/") ? 5 : 1, showStorageDetailsEx, x, h);');
  script = replaceRequired(script, /            x \+= .*id=mstoragelink .*\n/, '');
  script = replaceRegion(script, "            var link = Q('mstoragelink').value;", "            var data = '<metadata><headers>';",
    "            vaf = (vendor || 'Vendor') + '/' + (app || 'App') + '/' + filename;\n"
    + '            if (!legacyPage.validStoragePath(vaf)) { messagebox("Storage", "存储名称只接受字母、数字、点、下划线和连字符，每段至多 11 位。"); return; }\n'
    + '            if (!/^[a-z0-9.+_-]+\\/[a-z0-9.+_-]+$/i.test(mimetype)) { messagebox("Storage", "MIME 类型无效。"); return; }\n\n');
  script = replaceRequired(script, "            if (link != '') data += '<link>' + link + '</link>';\n", '');
  return script;
}

const eventTypes = 'click|dblclick|change|input|keyup|keypress|keydown|dragstart|dragend|dragenter|dragleave|dragover|drop';

function externalizeEvents(html, script) {
  const handlers = [];
  const attribute = new RegExp(`\\bon(${eventTypes})=(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'g');
  html = html.replace(attribute, (_, event, doubleQuoted, singleQuoted, bare) => {
    const body = doubleQuoted ?? singleQuoted ?? bare;
    handlers.push(`function(event) { ${body}; }`);
    return `data-legacy-static-${event}="${handlers.length - 1}"`;
  });

  // 上游在单引号字符串里拼接控件。每页随机标识只进入这些构建期已知的事件属性。
  const dynamicAttribute = new RegExp(`\\bon(${eventTypes})=(\\\\'|")?`, 'g');
  script = script.replace(dynamicAttribute, (_, event, quote = '') => (
    `data-legacy-${event}=${quote}' + legacyPage.eventPrefix + '`
  ));
  script += `\nvar legacyStaticHandlers = [\n    ${handlers.join(',\n    ')}\n];\n`;
  return { html, script };
}

export function compileLegacy(source, hasTheme = false) {
  const selected = selectFeatures(source, new Set(features));
  const page = /^(?<before>[\s\S]+?)<script type="text\/javascript">(?<script>[\s\S]+)<\/script>(?<after>\s*<\/body>\s*<\/html>\s*)$/.exec(selected);
  if (!page) throw new Error('上游主脚本标签已变更');
  const html = prepareMarkup(page.groups.before, hasTheme);
  const consoleScript = prepareStorage(prepareConsole(page.groups.script));
  const compiled = externalizeEvents(html, consoleScript);
  const script = '/* MeshCommander（Ylian Saint-Hilaire，Apache-2.0）。amt-console 构建时限制面板、页面事件和传输。 */\n'
    + `var legacyAssetUrl = document.currentScript.src;\n${compiled.script}`;
  new Script(script, { filename: 'legacy-console.js' });
  return {
    html: compiled.html + '<script src="legacy-console.js"></script>\n'
      + '    <script src="amt-script-0.2.0.js"></script>\n'
      + '    <script type="module" src="legacy-browser.mjs"></script>' + page.groups.after,
    script,
  };
}

export function compileLegacyScriptRunner(source) {
  let script = selectFeatures(source, new Set(features), { requireAll: false });
  // 已移除的运行器不能被定时器、对话框或请求回调再次激活。
  for (const method of ['start', 'reset', 'step', 'xxStepDialogOk', 'xxWsmanReturn', 'xxSignWithDummyCaReturn']) {
    const declaration = new RegExp(`^    obj\\.${method} = function \\([^\\n]*\\) \\{$`, 'm');
    script = replaceRequired(script, declaration, `${script.match(declaration)?.[0]}\n        if (obj.disposed) return;`);
  }
  script = replaceRequired(script, 'if (keywords.length == 0) continue; // Skip blank lines',
    `if (!keywords) {
            if (scriptline.trim() === '') continue; // Skip whitespace-only lines.
            if (onmsg) onmsg("Unable to compile line " + (Number(i) + 1) + ".");
            return '';
        }`);
  script = replaceRequired(script, /^\s*console\.log\(argsval\[1\], argsval\[2\], argsval\[1\]\.charCodeAt\(argsval\[2\]\)\);\n/m, '');
  script = replaceRequired(script, ' } else { console.log(obj.toString(argsval[0])); }', ' }');
  script = replaceRequired(script, 'setDialogMode(11, argsval[0], argsval[2], obj.xxStepDialogOk, argsval[1], obj);',
    `// 发布版将脚本传入的标题和正文显示为纯文本，并保留换行。
                            for (const [id, value] of [['id_dialogtitle', argsval[0]], ['id_dialogOptions', argsval[1]]]) {
                                const text = document.createElement('span');
                                text.style.whiteSpace = 'pre-wrap';
                                text.textContent = value ?? '';
                                Q(id).replaceChildren(text);
                            }
                            setDialogMode(11, null, argsval[2], obj.xxStepDialogOk, null, obj);`);
  script = '// amt-console：只注册构建版本所包含的脚本操作，输出由页面处理。\n' + script;
  new Script(script, { filename: 'amt-script-0.2.0.js' });
  return script;
}
