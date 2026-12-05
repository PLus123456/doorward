// 使用 Chrome DevTools 管道操作独立临时用户目录。浏览器只访问本次运行的假服务。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { startDemo } from './demo.mjs';
import { codeNow } from '../server/test/totp-helper.mjs';

async function browser(dir) {
  const executable = process.env.AMT_CHROME ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');
  const child = spawn(executable, ['--headless','--remote-debugging-pipe','--disable-background-networking',
    '--disable-component-update','--disable-sync','--no-default-browser-check','--no-first-run',
    '--disable-extensions','--disable-gpu','--disable-breakpad','--disable-crash-reporter',
    '--user-data-dir='+dir,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  const stopped = once(child,'close').catch(() => {});
  const pending = new Map();
  let sequence = 0, carry = Buffer.alloc(0), exceptions = 0;
  function send(method, params = {}, sessionId) {
    return new Promise((resolve,reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('浏览器响应超时：'+method)); },10000);
      pending.set(id,result => { clearTimeout(timer); result.error ? reject(new Error('浏览器命令失败：'+method)) : resolve(result.result); });
      child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
    });
  }
  function disconnected() {
    for (const settle of pending.values()) settle({error:true});
    pending.clear();
  }
  child.once('close',disconnected);
  child.once('error',disconnected);
  child.stdio[3].on('error',disconnected);
  child.stdio[4].on('data',chunk => {
    carry = Buffer.concat([carry,chunk]);
    let i;
    while ((i=carry.indexOf(0)) >= 0) {
      const event = JSON.parse(carry.subarray(0,i));
      carry = carry.subarray(i+1);
      if (event.method === 'Runtime.exceptionThrown') exceptions++;
      if (pending.has(event.id)) { pending.get(event.id)(event); pending.delete(event.id); }
    }
  });
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const timeout = setTimeout(() => child.kill('SIGKILL'),3000);
    try { await stopped; } finally { clearTimeout(timeout); }
  };
  try {
    const {targetId} = await send('Target.createTarget',{url:'about:blank'});
    const {sessionId} = await send('Target.attachToTarget',{targetId,flatten:true});
    const call = (method,params) => send(method,params,sessionId);
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Page.addScriptToEvaluateOnNewDocument',{source:`window.violations = []; addEventListener('securitypolicyviolation', e => window.violations.push(e.effectiveDirective));`});
    async function evaluate(expression) {
      const {result,exceptionDetails} = await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if (exceptionDetails) throw new Error('浏览器页面脚本执行失败。');
      return result.value;
    }
    return {call,evaluate,close,get exceptions() { return exceptions; }};
  } catch (error) { await close(); throw error; }
}
const root = await mkdtemp(join(tmpdir(),'amt-browser-'));
let chrome, demo;
try {
  const accountPath = join(root,'account.local.json');
  demo = await startDemo({port:0,accountPath});
  chrome = await browser(join(root,'profile'));
  const visit = url => chrome.call('Page.navigate',{url});
  const evaluate = chrome.evaluate;
  async function until(expression,name) {
    const end = Date.now()+20000;
    while (Date.now()<end) {
      if (await evaluate(expression)) return;
      await delay(100);
    }
    throw new Error('浏览器等待超时：'+name);
  }
  const hasApp = await access(new URL('../app/dist/index.html',import.meta.url)).then(() => true,() => false);
  if (hasApp) {
    await visit(demo.app.origin + '/devices/fixture/overview');
    await until("document.readyState === 'complete' && document.querySelector('#root')?.childElementCount > 0",'工作台路由');
    assert.deepEqual(await evaluate('window.violations'),[]);
    assert.equal(await evaluate("fetch('/api/devices').then(r=>r.status)"),401);
    console.log('浏览器通过：当前工作台构建挂载，无 CSP 违规，未登录读取设备清单返回 401。');
  } else {
    console.log('工作台构建尚未提供，本次检查使用服务说明页和 SDK 演示页。');
  }
  await visit(demo.app.origin + '/sdk/demo/');
  await until("document.querySelector('#login-form') && !document.querySelector('#login-form').hidden",'演示登录页');
  const {username,password} = JSON.parse(await readFile(accountPath,'utf8'));
  const set = (id,value) => evaluate("document.getElementById("+JSON.stringify(id)+").value="+JSON.stringify(value)+";true");
  const submit = id => evaluate("document.getElementById("+JSON.stringify(id)+").requestSubmit();true");
  await set('username',username);
  await set('password',password);
  await submit('login-form');
  await until("document.querySelector('#totp-setup-button')?.offsetWidth",'两步验证设置');
  await evaluate("document.querySelector('#totp-setup-button').click()");
  await until("document.querySelector('#setup-secret')?.textContent.trim()",'生成密钥');
  const secret = await evaluate("document.querySelector('#setup-secret').textContent.trim()");
  await set('setup-code',codeNow(secret));
  await submit('totp-setup-form');
  await until("document.querySelector('#device')?.value && document.querySelector('#connect-desktop')?.offsetWidth",'可用设备');
  await evaluate("document.querySelector('#connect-desktop').click()");
  await until("document.querySelector('#desktop-status')?.textContent.includes('已连接')",'远程桌面');
  const screenshot = () => evaluate("document.querySelector('#desktop-canvas').toDataURL('image/png')");
  const first = await screenshot();
  assert.ok(first.startsWith('data:image/png;base64,') && first.length > 1000);
  await until("document.querySelector('#desktop-canvas').toDataURL('image/png') !== "+JSON.stringify(first),'桌面持续出帧');
  await evaluate("document.querySelector('#connect-terminal').click()");
  await until("document.querySelector('#terminal-status')?.textContent.includes('已连接')",'串口终端');
  await evaluate("document.querySelector('#terminal-view [tabindex]').focus()");
  for (const key of 'portcheck') await chrome.call('Input.dispatchKeyEvent',{type:'keyDown',key,text:key});
  await until("document.querySelector('#terminal-view')?.textContent.includes('portcheck')",'串口键盘回显');
  await evaluate(`const imageInput = document.querySelector('#cdrom'); const files = new DataTransfer(); files.items.add(new File([new Uint8Array(65536)],'demo.iso')); imageInput.files=files.files; imageInput.dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('#mount-media').click();`);
  await until("document.querySelector('#media-status')?.textContent.includes('已连接')",'挂载镜像');
  await until("/读了 [1-9][0-9]* 次/.test(document.querySelector('#media-stats')?.textContent || '')",'设备读取镜像');
  assert.deepEqual(await evaluate('window.violations'),[]);
  console.log('浏览器通过：登录、首次两步验证、动态桌面、串口、镜像，无演示页 CSP 违规。');
  await visit(demo.app.origin+'/legacy/?device='+encodeURIComponent(demo.device.id)+'&panel=8&embed=1');
  await until("document.readyState === 'complete' && location.pathname === '/legacy/'",'高级控制台');
  await until("document.querySelector('#p8')?.offsetWidth && /192\\.0\\.2\\.20|02[-:]00[-:]00[-:]00[-:]00[-:]20/i.test(document.querySelector('#p8').innerText)",'原版网络面板读回假设备网卡');
  assert.deepEqual(await evaluate('window.violations'),[]);
  assert.equal(chrome.exceptions,0,'浏览器工作台、SDK 或高级页存在未处理的脚本异常。');
  console.log('浏览器通过：原版网络面板读回假设备网卡，无 CSP 违规或未处理的脚本异常。');
} finally {
  try { await chrome?.close(); } finally {
    try { await demo?.close(); } finally { await rm(root,{recursive:true,force:true,maxRetries:3}); }
  }
}
