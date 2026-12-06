import { isIP } from 'node:net';
import { cleanText, readHardware, readModel } from './inventory.mjs';
import { readAudit, readEvents, secondsToIso } from './logs.mjs';
import { availablePowerActions, readPower, requestPower } from './power.mjs';
import { boolean, field, integer, optional, SoapFault, Wsman } from './soap.mjs';
import { AmtError } from './transport.mjs';

export { AmtError, availablePowerActions };

function consentInfo(instance) {
  const mode = integer(field(instance, 'OptInRequired'));
  const required = mode === 0 ? 'none' : mode === 1 ? 'kvm' : mode === 0xFFFFFFFF ? 'all' : 'unknown';
  return { required, state: integer(field(instance, 'OptInState')) };
}

export async function readConsent(options) {
  try {
    return consentInfo(await new Wsman(options).get('IPS_OptInService'));
  } catch (error) {
    if (error instanceof SoapFault && error.unavailable) return { required: 'unknown', state: null };
    throw error;
  }
}

export async function invokeConsent({ action, code, ...options }) {
  const methods = new Map([['start', 'StartOptIn'], ['submit', 'SendOptInCode'], ['cancel', 'CancelOptIn']]);
  const method = methods.get(action);
  if (!method || (action === 'submit' && (typeof code !== 'string' || !/^\d{6}$/.test(code)))) {
    throw new AmtError('not_available');
  }
  const fields = action === 'submit' ? { OptInCode: code } : {};
  const result = await new Wsman(options).invoke('IPS_OptInService', method, fields);
  const returnValue = integer(field(result, 'ReturnValue'));
  if (returnValue === null) throw new AmtError('amt_error');
  return returnValue;
}

function networkInterface(instance) {
  const rawMac = field(instance, 'MACAddress')?.replace(/[-:]/g, '');
  if (!rawMac || !/^[a-f\d]{12}$/i.test(rawMac) || rawMac === '000000000000') return null;
  const kind = /\s1$/.test(field(instance, 'InstanceID') ?? '') || integer(field(instance, 'WLANLinkProtectionLevel')) > 0
    ? 'wireless' : 'wired';
  const ip = field(instance, 'IPAddress');
  return {
    kind, mac: rawMac.toUpperCase().match(/../g).join(':'), ip: ip && ip !== '0.0.0.0' && ip !== '::' && isIP(ip) ? ip : null,
    dhcp: boolean(field(instance, 'DHCPEnabled')), linkUp: boolean(field(instance, 'LinkIsUp')),
  };
}

async function readVersion(channel) {
  if (channel.serverVersion) return channel.serverVersion;
  const software = await optional(channel.enumerate('CIM_SoftwareIdentity'), []);
  const identified = software.find((instance) => field(instance, 'InstanceID') === 'AMT');
  const version = field(identified, 'VersionString') ?? channel.serverVersion;
  return version && /^\d+(?:\.\d+){1,4}$/.test(version) ? version : null;
}

async function readControlMode(channel) {
  const service = await optional(channel.get('IPS_HostBasedSetupService'));
  const mode = integer(field(service, 'CurrentControlMode'));
  if (mode === 1) return 'client';
  if (mode === 2) return 'admin';
  if (mode === 0) return 'unknown';

  const legacy = await optional(channel.get('AMT_SetupAndConfigurationService'));
  const provisioningMode = integer(field(legacy, 'ProvisioningMode'));
  if (field(legacy, 'ProvisioningState') !== '2') return 'unknown';
  if (provisioningMode === 4) return 'client';
  return [1, 2, 3].includes(provisioningMode) ? 'admin' : 'unknown';
}

async function readDeviceOverview(channel, general) {
  const redirection = await optional(channel.get('AMT_RedirectionService'));
  const redirectionEnabled = boolean(field(redirection, 'ListenerEnabled'));
  const redirectionState = integer(field(redirection, 'EnabledState'));
  const kvm = await optional(channel.get('CIM_KVMRedirectionSAP'));
  const kvmState = integer(field(kvm, 'EnabledState'));
  const optIn = consentInfo(await optional(channel.get('IPS_OptInService')));
  const boot = await optional(channel.get('AMT_BootCapabilities'));
  const powerCapabilities = {
    bios: boolean(field(boot, 'BIOSSetup')) === true, pxe: boolean(field(boot, 'ForcePXEBoot')) === true,
    media: redirectionEnabled === true && redirectionState !== null && (redirectionState & 1) !== 0,
    bootConsentPending: optIn.required === 'all' && ![3, 4].includes(optIn.state),
  };
  if (!general || redirectionEnabled === null || redirectionState === null || (kvm && kvmState === null)) {
    return { overview: null, powerCapabilities };
  }

  const features = {
    desktop: redirectionEnabled && (kvmState === 2 || (kvmState === 6 && field(kvm, 'RequestedState') === '2')),
    terminal: redirectionEnabled && (redirectionState & 2) !== 0,
    media: powerCapabilities.media,
  };
  const hostname = cleanText(field(general, 'HostName'));
  const domain = cleanText(field(general, 'DomainName'));
  const chassis = await optional(channel.get('CIM_Chassis'));
  const controlMode = await readControlMode(channel);
  const interfaces = await optional(channel.enumerate('AMT_EthernetPortSettings'), []);
  const clock = await optional(channel.invoke('AMT_TimeSynchronizationService', 'GetLowAccuracyTimeSynch'));
  const amtTime = field(clock, 'ReturnValue') === '0' ? secondsToIso(integer(field(clock, 'Ta0'))) : null;
  return {
    powerCapabilities,
    overview: {
      hostname: hostname && domain ? `${hostname}.${domain}` : hostname,
      model: readModel(chassis), controlMode, consent: optIn.required, features,
      network: interfaces.map(networkInterface).filter(Boolean), amtTime,
    },
  };
}

export class AmtClient {
  constructor({ resolveTarget, timeoutMs }) {
    this.resolveTarget = resolveTarget;
    this.timeoutMs = timeoutMs;
  }

  #channel(device, { signal, revalidate } = {}) {
    return new Wsman({
      resolveTarget: () => this.resolveTarget(device, 'wsman'),
      timeoutMs: this.timeoutMs,
      operationDeadline: Date.now() + 60_000,
      signal,
      beforeSend: revalidate && (() => {
        revalidate();
        signal?.throwIfAborted();
      }),
    });
  }

  async probe(device, { powerOnly = false, signal, revalidate } = {}) {
    const channel = this.#channel(device, { signal, revalidate });
    const power = await readPower(channel, { powerOnly });
    const status = {
      reachable: true, powerState: power.state, amtVersion: channel.serverVersion,
      powerCapabilities: { requestedStates: power.requestedStates },
    };
    if (powerOnly) return status;

    const general = await optional(channel.get('AMT_GeneralSettings'));
    if (!general && !power.association) throw new AmtError('amt_error');
    let overview = null;
    try {
      status.amtVersion = await readVersion(channel);
      const details = await readDeviceOverview(channel, general);
      overview = details.overview;
      Object.assign(status.powerCapabilities, details.powerCapabilities);
    } catch (error) {
      // 已读到的电源状态仍然可用，概览由调用方显示错误。
      if (!(error instanceof AmtError) || error.code === 'amt_auth_failed') throw error;
    }
    return { ...status, overview, overviewError: overview ? null : '读不到这台 AMT 的概览。' };
  }

  hardware(device, options) {
    return readHardware(this.#channel(device, options));
  }

  events(device, options) {
    return readEvents(this.#channel(device, options));
  }

  audit(device, options) {
    return readAudit(this.#channel(device, options));
  }

  power(device, action, authorize) {
    return requestPower(this.#channel(device), action, { authorize, openCleanupChannel: () => this.#channel(device) });
  }
}
