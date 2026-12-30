import * as Crypto from 'expo-crypto'
import * as SecureStore from 'expo-secure-store'
import { fetch as expoFetch } from 'expo/fetch'
import { Platform } from 'react-native'
import appConfig from '../../app.json'
import { decodeConnection, ServerConnectionClient, type ServerConnectionStorage } from './connection'

const options: SecureStore.SecureStoreOptions = {
  keychainService: 'goodbuddy.server-connection',
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}
const key = 'goodbuddy-server-connection'
const storage: ServerConnectionStorage = {
  async load() {
    if (!await SecureStore.isAvailableAsync()) throw new Error('设备安全存储不可用。')
    const value = await SecureStore.getItemAsync(key, options)
    return value ? decodeConnection(value) : null
  },
  async save(connection) {
    if (!await SecureStore.isAvailableAsync()) throw new Error('设备安全存储不可用。')
    await SecureStore.setItemAsync(key, JSON.stringify(connection), options)
  },
  async clear() {
    if (!await SecureStore.isAvailableAsync()) throw new Error('设备安全存储不可用。')
    await SecureStore.deleteItemAsync(key, options)
  }
}

export const nativeServerConnection = new ServerConnectionClient(storage, async () => ({
  deviceId: Crypto.randomUUID(),
  proof: Array.from(await Crypto.getRandomBytesAsync(32), byte => byte.toString(16).padStart(2, '0')).join(''),
  name: 'GoodBuddy Mobile', platform: Platform.OS, appVersion: appConfig.expo.version
}), (input, init) => expoFetch(String(input), init))
