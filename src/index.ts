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

// Headless core — usable without React. See also the `expo-iap-kit/headless`
// entry point, which pulls in none of the React/zustand layer above.
export {
  createIapCore,
  type EntitlementCodec,
  type IapCore,
  type IapCoreConfig,
} from './core/createIapCore';
export { createExpoIapPort, type ExpoIapModuleLike } from './core/expoIapPort';
export { loadExpoIapPort, resetExpoIapPort } from './adapters/expoIapModule';
export { asyncStoragePort } from './adapters/asyncStorage';
export { rnPlatform } from './adapters/reactNativePlatform';
export {
  applyLocalExpiry,
  applyPurchase,
  applyStoreAnswer,
  decodeRecord,
  DEFAULT_GRACE_MS,
  encodeRecord,
  EMPTY_ENTITLEMENT,
  isEntitled,
  isEntitledRow,
  pickEntitlement,
} from './core/entitlement';
export {
  attempt,
  classifyStoreError,
  extractCode,
  extractMessage,
  USER_CANCELLED,
  type StoreErrorClass,
  type StoreErrorInfo,
} from './core/errors';
export { canFinish, createFinisher, finishKeyOf, type Finisher } from './core/finish';
export { runFetchProducts, type ProductsDeps } from './core/products';
export { purchaseRequestFor, runPurchase, type PurchaseDeps } from './core/purchase';
export { runRestore, type RestoreDeps } from './core/restore';
export {
  consoleLogger,
  nullIapPort,
  silentLogger,
  StoreUnavailableError,
  systemClock,
  type ClockPort,
  type IapPort,
  type LoggerPort,
  type PlatformPort,
  type StoragePort,
  type Unsubscribe,
} from './core/ports';
export type {
  Entitlement,
  EntitlementRow,
  EntitlementSource,
  EntitlementStatus,
  ProductsResult,
  PurchaseOutcome,
  RawActiveSubscription,
  RawProduct,
  RawPurchase,
  RestoreOutcome,
  StoreAnswer,
} from './core/types';

// Utilities
export {
  calculateWeeklyPrice,
  calculateYearlyDiscount,
  calculateDiscountPercent,
  formatWeeklyPrice,
  extractPrice,
} from './utils/pricing';
export { getTrialText } from './utils/getTrialText';
export {
  extractFreeTrial,
  describeIntroOffer,
  getSubscriptionGroupId,
  parseIso8601Period,
  formatPeriod,
  type IntroPeriod,
  type TrialUnit,
  type IntroOfferSource,
  type IntroOfferDiagnostics,
} from './utils/introOffer';
export { isExpoGo } from './utils/isExpoGo';

// Types
export type {
  IAPKitConfig,
  IAPContextValue,
  ProductSubscription,
  Purchase,
} from './types';
