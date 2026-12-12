import Constants from 'expo-constants';
import { AppState, Linking, Platform } from 'react-native';
import { asyncStoragePort } from './adapters/asyncStorage';
import { createExpoIapPort } from './core/expoIap';
import type { StorePort } from './core/ports';
import { createPurchases } from './core/purchases';
import type { Purchases, PurchasesConfig } from './core/types';
import { isExpoGo } from './utils/isExpoGo';

let instance: Purchases | null = null;

/**
 * The stub's path never loads the native billing module (contract §12): Expo Go
 * and a build without the native module get `null`, and `enabled: false` never
 * gets here.
 */
function loadStore(): StorePort | null {
  if (isExpoGo || (Platform.OS !== 'ios' && Platform.OS !== 'android')) return null;
  try {
    const mod = require('expo-iap');
    const major = parseInt(require('expo-iap/package.json').version, 10);
    return createExpoIapPort(mod, major);
  } catch (error) {
    console.warn('[iap] expo-iap is not available; purchases are off', error);
    return null;
  }
}

/** Once per process; a second call throws. Call it at startup, before any screen asks for products. */
export function configure(config: PurchasesConfig): Purchases {
  if (instance) throw new Error('expo-iap-kit: configure() was already called');
  instance = createPurchases(config, {
    store: config.enabled === false ? null : loadStore(),
    os: Platform.OS === 'android' ? 'android' : 'ios',
    storage: config.storage ?? asyncStoragePort,
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onForeground(fn) {
      let previous = AppState.currentState;
      AppState.addEventListener('change', (next) => {
        // Not inactive → active: the purchase sheet itself makes the app inactive.
        if (next === 'active' && previous === 'background') fn();
        previous = next;
      });
    },
    openUrl: (url) => Linking.openURL(url).then(
      () => true,
      () => false
    ),
    packageName: Constants.expoConfig?.android?.package ?? null,
    logger: { warn: (message, error) => console.warn(message, error ?? '') },
  });
  return instance;
}

/** The configured instance; throws before `configure()`. */
export function getPurchases(): Purchases {
  if (!instance) throw new Error('expo-iap-kit: call configure() first');
  return instance;
}
