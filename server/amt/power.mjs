import { boolean, children, endpointReference, field, integer, optional, SoapFault, value } from './soap.mjs';
import { AmtError } from './transport.mjs';

const powerCodes = new Map([
  ['on', 2], ['off-soft', 12], ['off-hard', 8], ['reset', 10], ['cycle', 5], ['sleep', 4], ['hibernate', 7],
  ['on-bios', 2], ['reset-bios', 10], ['reset-pxe', 10], ['reset-ider-cd', 10], ['reset-ider-floppy', 10],
]);
const bootActions = new Set(['on-bios', 'reset-bios', 'reset-pxe', 'reset-ider-cd', 'reset-ider-floppy']);
const basicTransitions = [2, 5, 8, 10];
const managedSystem = endpointReference('CIM_ComputerSystem', { CreationClassName: 'CIM_ComputerSystem', Name: 'ManagedSystem' });
const bootConfig = endpointReference('CIM_BootConfigSetting', { InstanceID: 'Intel(r) AMT: Boot Configuration 0' });
const pxe = endpointReference('CIM_BootSourceSetting', { InstanceID: 'Intel(r) AMT: Force PXE Boot' });
const bootSettingsClass = 'AMT_BootSettingData';
const bootConfigClass = 'CIM_BootConfigSetting';
const coreBootSettings = ['BIOSSetup', 'BIOSPause', 'UseSOL', 'UseIDER', 'UseSafeMode', 'OptionsCleared'];
const hazardousSettings = ['SecureErase', 'PlatformErase', 'ConfigurationDataReset', 'ReflashBIOS', 'UserPasswordBypass'];

export class BootSafetyError extends AmtError {
  constructor(hazardous = false) {
    super('not_available', hazardous ? 'AMT 有待执行的高风险启动选项。' : '无法确认 AMT 的启动设置，请检查设备。');
    this.hazardous = hazardous;
  }
}

export function requiresBootSafetyCheck(code) {
  // 只有已知的休眠和关机命令可以跳过启动预检。
  return ![4, 7, 8, 12].includes(code);
}

function bootProperty(instance, name) {
  const key = name.toLowerCase();
  const matches = instance.children.filter(({ name: property }) => property.toLowerCase() === key);
  if (matches.length === 0) return null;
  const [property] = matches;
  if (matches.length !== 1 || property.children.length ||
      (property.namespace !== instance.namespace && property.namespace !== '') ||
      Object.values(property.attributes).some(({ local }) => local === 'nil')) throw new BootSafetyError();
  return property.text.trim();
}

function bootFlag(instance, name) {
  const setting = bootProperty(instance, name);
  if (setting === null) return null;
  const enabled = boolean(setting.toLowerCase());
  if (enabled === null) throw new BootSafetyError();
  return enabled;
}

export async function requireSafeBoot(channel, { allowUnsupported = true } = {}) {
  let settings;
  try {
    settings = await channel.get(bootSettingsClass);
  } catch (error) {
    if (allowUnsupported && error instanceof SoapFault && error.unsupportedResource) return;
    if (error instanceof AmtError && error.code === 'amt_error') throw new BootSafetyError();
    throw error;
  }
  // 实例标识和已知基础设置共同确认可读实例，旧固件可省略不支持的可选属性。
  if (!settings || !bootProperty(settings, 'InstanceID') ||
      coreBootSettings.filter((name) => bootFlag(settings, name) !== null).length < 2) throw new BootSafetyError();
  for (const name of hazardousSettings) {
    if (bootFlag(settings, name)) throw new BootSafetyError(true);
  }
  const parameterCount = bootProperty(settings, 'UefiBootNumberOfParams');
  if (parameterCount !== null) {
    const count = integer(parameterCount);
    if (count === null) throw new BootSafetyError();
    if (count > 0) throw new BootSafetyError(true);
  }
  if (bootProperty(settings, 'UefiBootParametersArray')) throw new BootSafetyError(true);
}

function powerState(code) {
  if (code === 2) return 'on';
  if (code === 3 || code === 4) return 'sleep';
  if (code === 7) return 'hibernate';
  if (code === 6 || code === 8) return 'off';
  return 'unknown';
}

function transitionValues(node, key) {
  return children(node, key).map((transition) => integer(value(transition))).filter((code) => code !== null);
}

export async function readPower(channel, { powerOnly = false } = {}) {
  const associationClass = 'CIM_AssociatedPowerManagementService';
  let association = await optional(channel.get(associationClass));
  if (!powerOnly && field(association, 'PowerState') === null) {
    const services = await optional(channel.enumerate(associationClass), []);
    association = services.find((service) => field(service, 'PowerState') !== null) ?? association;
  }
  if (!powerOnly && field(association, 'PowerState') === null) {
    const services = await optional(channel.enumerate('CIM_ServiceAvailableToElement', [associationClass]), []);
    association = services.find((service) => field(service, 'PowerState') !== null) ?? association;
  }
  let state = powerState(integer(field(association, 'PowerState')));
  if (state === 'on' && Number.parseInt(channel.serverVersion, 10) >= 10) {
    const os = await optional(channel.get('IPS_PowerManagementService'));
    if (integer(field(os, 'OSPowerSavingState')) === 3) state = 'sleep';
  }
  let requestedStates = transitionValues(association, 'AvailableRequestedPowerStates');
  if (!powerOnly && !requestedStates.length) {
    const capabilities = await optional(channel.get('CIM_PowerManagementCapabilities'));
    requestedStates = transitionValues(capabilities, 'RequestedPowerStatesSupported');
  }
  return { state, requestedStates: requestedStates.length ? requestedStates : powerOnly ? undefined : basicTransitions, association };
}

export function availablePowerActions(state, capabilities, { mediaAvailable = false } = {}) {
  if (!capabilities || state === 'unknown') return [];
  const { requestedStates = [], bios, pxe: pxeSupported, media, bootConsentPending } = capabilities;
  const sleeping = state === 'sleep';
  const on = state === 'on';
  const off = state === 'off' || state === 'hibernate';
  const actions = [];
  function include(action, available) {
    if (available && requestedStates.includes(powerCodes.get(action))) actions.push(action);
  }
  include('on', off || sleeping);
  include('off-soft', on);
  include('off-hard', on);
  include('reset', on);
  include('cycle', on || sleeping);
  include('sleep', on);
  include('hibernate', on);
  if (!bootConsentPending) {
    include('on-bios', off && bios);
    include('reset-bios', on && bios);
    include('reset-pxe', on && pxeSupported);
    include('reset-ider-cd', on && media && mediaAvailable);
    include('reset-ider-floppy', on && media && mediaAvailable);
  }
  return actions;
}

function bootOptions(instance, action) {
  const instanceId = field(instance, 'InstanceID');
  const elementName = field(instance, 'ElementName');
  if (!instanceId || !elementName) throw new AmtError('amt_error');
  const media = action === 'reset-ider-cd' || action === 'reset-ider-floppy';
  const options = {
    InstanceID: instanceId, ElementName: elementName, UseSOL: false, UseSafeMode: false, ReflashBIOS: false,
    BIOSSetup: action === 'on-bios' || action === 'reset-bios', BIOSPause: false,
    LockPowerButton: false, LockResetButton: false, LockKeyboard: false, LockSleepButton: false,
    UserPasswordBypass: false, ForcedProgressEvents: false, FirmwareVerbosity: 0, ConfigurationDataReset: false,
    UseIDER: media, IDERBootDevice: action === 'reset-ider-cd' ? 1 : 0, BootMediaIndex: 0,
  };
  for (const key of ['SecureErase', 'PlatformErase']) {
    if (field(instance, key) !== null) options[key] = false;
  }
  // 镜像启动遵循设备原有的 Secure Boot 设置。
  const secureBoot = boolean(field(instance, 'EnforceSecureBoot'));
  if (secureBoot !== null) options.EnforceSecureBoot = secureBoot;
  return options;
}

function validateMethod(result, asynchronous = false) {
  const code = integer(field(result, 'ReturnValue'));
  if (code === 0 || (asynchronous && code === 4096)) return;
  if ([1, 5, 6, 4097, 4099].includes(code)) throw new AmtError('not_available');
  throw new AmtError('amt_error');
}

async function clearBootOrder(channel, beforeSend) {
  validateMethod(await channel.invoke(bootConfigClass, 'ChangeBootOrder', {}, {}, beforeSend));
}

export async function requestPower(channel, action, { authorize, openCleanupChannel = () => channel } = {}) {
  const code = powerCodes.get(action);
  if (code === undefined) throw new AmtError('not_available');
  const invokePower = (beforeSend) => channel.invoke('CIM_PowerManagementService', 'RequestPowerStateChange',
    { PowerState: code }, { ManagedElement: managedSystem }, beforeSend);
  if (!bootActions.has(action)) {
    if (requiresBootSafetyCheck(code)) await requireSafeBoot(channel);
    validateMethod(await invokePower(authorize), true);
    return;
  }

  const existing = await channel.get(bootSettingsClass);
  const requested = bootOptions(existing, action);
  const neutral = bootOptions(existing, 'on');
  const clearStagedSettings = async () => {
    // 清理只对原设备写回中性设置，使用独立预算以免前序操作超时后无法回收。
    const cleanupChannel = openCleanupChannel();
    await clearBootOrder(cleanupChannel).catch(() => {});
    await cleanupChannel.put(bootSettingsClass, neutral).catch(() => {});
  };
  let staged = false;
  let powerSent = false;
  let reply;
  try {
    await clearBootOrder(channel, authorize);
    await channel.put(bootSettingsClass, requested, () => {
      staged = false;
      authorize?.();
      staged = true;
    });
    if (action === 'reset-pxe') {
      validateMethod(await channel.invoke(bootConfigClass, 'ChangeBootOrder', {}, { Source: pxe }, authorize));
    }
    await requireSafeBoot(channel, { allowUnsupported: false });
    validateMethod(await channel.invoke('CIM_BootService', 'SetBootConfigRole', { Role: 1 }, { BootConfigSetting: bootConfig }, authorize));
    await requireSafeBoot(channel, { allowUnsupported: false });
    reply = await invokePower(() => {
      // Digest 重试前若失去权限，首次请求只得到鉴权质询。
      powerSent = false;
      authorize?.();
      powerSent = true;
    });
  } catch (error) {
    // 请求已发送但没有收到确认时，电源动作可能已经在执行。
    if (staged && (!powerSent || error instanceof SoapFault)) await clearStagedSettings();
    if (error instanceof SoapFault && error.accessDenied) throw new AmtError('not_available', 'AMT 拒绝设置启动选项。');
    throw error;
  }
  try {
    validateMethod(reply, true);
  } catch (error) {
    if (integer(field(reply, 'ReturnValue')) !== null) await clearStagedSettings();
    throw error;
  }
}
