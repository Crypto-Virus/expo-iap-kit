import AsyncStorage from '@react-native-async-storage/async-storage';
import type { StoragePort } from '../core/ports';

export const asyncStoragePort: StoragePort = {
  getItem: (key) => AsyncStorage.getItem(key),
  setItem: (key, value) => AsyncStorage.setItem(key, value),
  removeItem: (key) => AsyncStorage.removeItem(key),
};
