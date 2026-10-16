/**
 * The headless entry point: `expo-iap-kit/headless`.
 *
 * Nothing reachable from here imports react, react-native, zustand, storage, or
 * expo-iap at runtime. Import this from a non-React app, a test, or any host
 * that wants the purchase logic without the state-management policy.
 */

export {
  createIapCore,
  type IapCore,
  type IapCoreConfig,
} from './core/createIapCore';

export {
  createExpoIapPort,
  type ExpoIapModuleLike,
} from './core/expoIapPort';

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

export {
  canFinish,
  createFinisher,
  finishKeyOf,
  type Finisher,
} from './core/finish';

export { runFetchProducts, type ProductsDeps } from './core/products';
export { runPurchase, purchaseRequestFor, type PurchaseDeps } from './core/purchase';
export { purchaseProof, purchaseProofs } from './core/proof';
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
  PurchaseProof,
  RawActiveSubscription,
  RawProduct,
  RawPurchase,
  RestoreOutcome,
  StoreAnswer,
} from './core/types';

export {
  describeIntroOffer,
  extractFreeTrial,
  formatPeriod,
  getSubscriptionGroupId,
  parseIso8601Period,
  type IntroOfferDiagnostics,
  type IntroOfferSource,
  type IntroPeriod,
  type TrialUnit,
} from './utils/introOffer';
export { getTrialText } from './utils/getTrialText';
export {
  calculateDiscountPercent,
  calculateWeeklyPrice,
  calculateYearlyDiscount,
  extractPrice,
  formatWeeklyPrice,
} from './utils/pricing';
