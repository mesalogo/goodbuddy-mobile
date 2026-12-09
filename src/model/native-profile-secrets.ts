import * as SecureStore from 'expo-secure-store'
import type { ProfileSecrets } from './model-profiles'

const options:SecureStore.SecureStoreOptions={
  keychainService:'goodbuddy.model-profiles',
  keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}
async function available(){
  if(!await SecureStore.isAvailableAsync())throw new Error('Device secure storage unavailable')
}
export const nativeProfileSecrets:ProfileSecrets={
  async get(key){await available();return SecureStore.getItemAsync(key,options)},
  async set(key,value){await available();await SecureStore.setItemAsync(key,value,options)},
  async remove(key){await available();await SecureStore.deleteItemAsync(key,options)}
}
