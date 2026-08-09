// Provider
export { IAPKitProvider, type IAPKitProviderProps } from './context/IAPKitProvider';

// Hooks
export { useIAPSetup, type UseIAPSetupConfig, type UseIAPSetupReturn } from './hooks/useIAPSetup';
export { useIAPContext } from './context/IAPContext';

// Store
export {
  useSubscription,
  getProductById,
  SUBSCRIPTION_STORAGE_KEY,
  type SubscriptionState,
} from './store/useSubscription';

// Headless core and utilities — usable without React. Re-exported wholesale
// from the `expo-iap-kit/headless` entry point, which pulls in none of the
// React/zustand layer above, so the two surfaces cannot drift.
export * from './headless';

// React-native bindings for the core's ports. Not in `./headless`: each one
// imports a native module the headless entry point promises not to touch.
export { loadExpoIapPort, resetExpoIapPort } from './adapters/expoIapModule';
export { asyncStoragePort } from './adapters/asyncStorage';
export { rnPlatform } from './adapters/reactNativePlatform';
export { isExpoGo } from './utils/isExpoGo';

// Types
export type {
  IAPKitConfig,
  IAPContextValue,
  ProductSubscription,
  Purchase,
} from './types';
