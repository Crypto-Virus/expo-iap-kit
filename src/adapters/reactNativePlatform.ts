import { Platform } from 'react-native';
import type { PlatformPort } from '../core/ports';

export const rnPlatform: PlatformPort = {
  os: Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : 'other',
};
