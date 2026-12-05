import { openDesktop } from './desktop.js';
import { openTerminal } from './terminal.js';
import { mountMedia } from './media.js';

export const amtSdk = Object.freeze({ openDesktop, openTerminal, mountMedia });
export default amtSdk;
