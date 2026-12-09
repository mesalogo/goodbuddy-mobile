import * as ImagePicker from 'expo-image-picker'
import { Directory,File,Paths } from 'expo-file-system'
import { MAX_IMAGE_BYTES } from '../model/image-input'
import { cameraCacheFileName,CameraMaterialError,type CameraPort } from './camera-material'

// ImagePicker is used exclusively for this foreground camera action. It may
// create both original and compressed files, including on cancellation.
function clearCameraCache(){
  const directory=new Directory(Paths.cache,'ImagePicker')
  if(!directory.exists)return
  for(const entry of directory.list()){
    if(entry instanceof File&&cameraCacheFileName(Paths.cache.uri,entry.uri)){
      entry.delete()
      if(entry.exists)throw new Error('Camera cache cleanup pending')
    }
  }
}

export const nativeCameraPort:CameraPort={
  async requestPermission(){
    const response=await ImagePicker.requestCameraPermissionsAsync()
    return response.granted
  },
  async capture(){
    // An interrupted activity has no verified conversation owner after reopen.
    // Discard its pending result, never attach it to the new conversation.
    await ImagePicker.getPendingResultAsync().catch(()=>null)
    clearCameraCache()
    return ImagePicker.launchCameraAsync({mediaTypes:['images'],allowsEditing:false,allowsMultipleSelection:false,quality:0.7,exif:false,base64:false})
  },
  open(asset){
    const name=cameraCacheFileName(Paths.cache.uri,asset.uri)
    if(!name)throw new CameraMaterialError('Camera returned an unexpected file. No material was saved.')
    const file=new File(Paths.cache,'ImagePicker',name)
    return {
      async read(){
        if(!file.exists||!Number.isSafeInteger(file.size)||file.size<=0||file.size>MAX_IMAGE_BYTES)
          throw new CameraMaterialError('Photo is unavailable or exceeds 4 MiB.')
        const bytes=await file.bytes()
        if(bytes.byteLength>MAX_IMAGE_BYTES)throw new CameraMaterialError('Photo exceeds 4 MiB.')
        return bytes
      }
    }
  },
  async cleanup(){
    clearCameraCache()
  }
}
