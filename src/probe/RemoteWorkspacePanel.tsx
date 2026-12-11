import {useState} from 'react'
import {View,Text,TextInput,Pressable,StyleSheet} from 'react-native'
import * as DocumentPicker from 'expo-document-picker'
import {File} from 'expo-file-system'
import {remoteReadConfigSchema,type RemoteReadConfig} from './remote-workspace'
export type RemoteWorkspaceSelection={config:RemoteReadConfig;password:string;privateKey:string}
export function RemoteWorkspacePanel({onSelect,onCancel}:{onSelect:(selection:RemoteWorkspaceSelection)=>void;onCancel:()=>void}){
 const [draft,setDraft]=useState({host:'',port:'22',user:'',hostKey:'',installationId:'',binaryDigest:'',root:'',paths:''})
 const [password,setPassword]=useState('')
 const [privateKey,setPrivateKey]=useState('')
 const [status,setStatus]=useState('')
 const [picking,setPicking]=useState(false)
 const fields=[['host','SSH host'],['port','SSH port'],['user','SSH user'],['hostKey','Pinned SSH host key (SHA256:...)'],['installationId','Installed Agent ID'],['binaryDigest','Installed Agent binary digest (sha256:...)'],['root','Canonical remote workspace root'],['paths','Allowed relative file paths (one per line)']] as const
 async function pick(){
   setPicking(true);setStatus('');setPrivateKey('');setPassword('')
   try{
     const selected=await DocumentPicker.getDocumentAsync({multiple:false,copyToCacheDirectory:false})
     if(selected.canceled)return
     const file=new File(selected.assets[0]!.uri)
     if(!file.exists||file.size<1||file.size>65536)throw Error('Key is unavailable or exceeds 64 KiB')
     const bytes=await file.bytes()
     if(bytes.length>65536)throw Error('Key exceeds limit')
     try{
       const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
       if(!/^-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u.test(text))throw Error('Expected a private key file')
       setPrivateKey(text)
     }finally{bytes.fill(0)}
     setStatus('Private key loaded for this request only.')
   }catch{setStatus('Could not read a private key. No key was saved.')}
   finally{setPicking(false)}
 }
 const select=()=>{
   const parsed=remoteReadConfigSchema.safeParse({...draft,port:Number(draft.port),paths:draft.paths.split(/\r?\n/u).filter(Boolean)})
   if(!parsed.success||(!password&&!privateKey)){setStatus('Check host, independently verified SSH fingerprint, installation digest, exact workspace, file paths and credential.');return}
   onSelect({config:parsed.data,password,privateKey});setPassword('');setPrivateKey('')
 }
 return <View style={styles.form}>
   <Text style={styles.title}>Remote workspace · one request</Text>
   <Text style={styles.note}>Connect to an existing GoodBuddy Agent over SSH. Verify the host fingerprint and installed binary digest independently before connecting. No host provisioning or automatic trust. Only the files listed below can be read by the model. No search commands, writes or shell. The chosen model receives requested pages. Credentials stay in memory until the request ends.</Text>
   {fields.map(([key,label])=><View key={key} style={{gap:4}}><Text style={styles.note}>{label}</Text><TextInput accessibilityLabel={label} style={styles.input} value={draft[key]} onChangeText={value=>setDraft(d=>({...d,[key]:value}))} autoCapitalize="none" autoCorrect={false} multiline={key==='paths'} maxLength={key==='paths'?4096:key==='root'?4096:512} editable={!picking}/></View>)}
   <Pressable accessibilityRole="button" disabled={picking} style={styles.button} onPress={()=>void pick()}><Text>{privateKey?'Replace imported private key':'Import private key (optional)'}</Text></Pressable>
   {privateKey!==''&&<Pressable accessibilityRole="button" style={styles.button} onPress={()=>{setPrivateKey('');setPassword('')}}><Text>Forget imported key</Text></Pressable>}
   <TextInput accessibilityLabel="SSH credential" secureTextEntry style={styles.input} value={password} onChangeText={setPassword} autoCapitalize="none" autoCorrect={false} maxLength={4096} placeholder={privateKey?'Key passphrase (if encrypted)':'SSH password'} editable={!picking}/>
   {!!status&&<Text style={styles.note}>{status}</Text>}
   <Pressable accessibilityRole="button" disabled={picking} style={styles.button} onPress={select}><Text>Use remote files in next request</Text></Pressable>
   <Pressable accessibilityRole="button" style={styles.button} onPress={onCancel}><Text>Cancel remote workspace</Text></Pressable>
 </View>
}
const styles=StyleSheet.create({form:{gap:10},title:{fontSize:19,fontWeight:'600',color:'#192b43'},note:{fontSize:14,color:'#36485d'},input:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:8,padding:10,color:'#172033',backgroundColor:'#fff'},button:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:8,padding:10,alignItems:'center',backgroundColor:'#fff'}})
