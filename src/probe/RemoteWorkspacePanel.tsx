import {useState,useEffect} from 'react'
import {View,Text,TextInput,Pressable,StyleSheet,AppState} from 'react-native'
import * as DocumentPicker from 'expo-document-picker'
import {File} from 'expo-file-system'
import {remoteReadConfigSchema,programmingToolNames,type RemoteHostConfig,type RemoteReadConfig} from './remote-workspace'
export type RemoteWorkspaceSelection={config:RemoteReadConfig;password:string;privateKey:string;saveHost:boolean}
export function RemoteWorkspacePanel({onSelect,onCancel,initialHost,onForget}:{onSelect:(selection:RemoteWorkspaceSelection)=>Promise<void>;onCancel:()=>void;initialHost:RemoteHostConfig|null;onForget:()=>Promise<void>}){
 const [draft,setDraft]=useState({...{host:'',port:'22',user:'',hostKey:'',installationId:'',binaryDigest:'',root:''},...(initialHost?{...initialHost,port:String(initialHost.port)}:{}),paths:''})
 const [password,setPassword]=useState('')
 const [privateKey,setPrivateKey]=useState('')
 const [status,setStatus]=useState('')
 const [picking,setPicking]=useState(false)
 const [tools,setTools]=useState<(typeof programmingToolNames)[number][]>([])
 const [accepted,setAccepted]=useState(false)
 const [saveHost,setSaveHost]=useState(false)
 const [saving,setSaving]=useState(false)
 useEffect(()=>{const sub=AppState.addEventListener('change',state=>{if(state!=='active'){setPassword('');setPrivateKey('');setTools([]);setAccepted(false)}});return ()=>sub.remove()},[])
 const toggle=(name:(typeof programmingToolNames)[number])=>{setTools(t=>t.includes(name)?t.filter(n=>n!==name):[...t,name]);setAccepted(false)}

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
 const select=async()=>{
   const parsed=remoteReadConfigSchema.safeParse({...draft,port:Number(draft.port),paths:tools.length?[]:draft.paths.split(/\r?\n/u).filter(Boolean),...(tools.length?{programmingTools:tools}:{})})
   if(!parsed.success||(!password&&!privateKey)){setStatus('Check host, independently verified SSH fingerprint, installation digest, exact workspace, file paths and credential.');return}
   if(tools.length&&!accepted){setStatus('Confirm this request’s exact tool permissions first.');return}
   setSaving(true)
   try{await onSelect({config:parsed.data,password,privateKey,saveHost});setPassword('');setPrivateKey('')}
   catch{setStatus('Could not confirm local Host configuration. No remote request was sent.')}
   finally{setSaving(false)}

 }
 return <View style={styles.form}>
   <Text style={styles.title}>Remote workspace · one request</Text>
   <Text style={styles.note}>Connect to an existing GoodBuddy Agent over SSH. Verify the host fingerprint and installed binary digest independently before connecting. No host provisioning or automatic trust. Default: read only the listed files. The optional programming capabilities below grant broader access for one request. The chosen model receives results. Credentials are not saved. Programming output may be retained locally in this conversation (up to 1 MiB per request); saved copies can be removed. A later model request does not automatically receive them.</Text>
   {fields.filter(([key])=>key!=='paths'||tools.length===0).map(([key,label])=><View key={key} style={{gap:4}}><Text style={styles.note}>{label}</Text><TextInput accessibilityLabel={label} style={styles.input} value={draft[key]} onChangeText={value=>{setDraft(d=>({...d,[key]:value}));setAccepted(false)}} autoCapitalize="none" autoCorrect={false} multiline={key==='paths'} maxLength={key==='paths'?4096:key==='root'?4096:512} editable={!picking}/></View>)}
   <Text style={styles.title}>Optional programming capabilities</Text>
   <Text style={styles.note}>Selecting any capability also allows reading any workspace-relative file. Search runs native rg arguments with remote user permissions (including possible access outside the root). Patch can add, change or delete workspace files. Process execution runs commands as the remote user, not in a sandbox. Subagent delegation makes additional requests to the same model (provider charges may apply), inherits only the selected tools, and cannot delegate again. One child per foreground request.</Text>
   {programmingToolNames.map(name=><Pressable key={name} accessibilityRole="checkbox" accessibilityState={{checked:tools.includes(name)}} accessibilityLabel={'Enable '+name} disabled={saving||picking} style={styles.button} onPress={()=>toggle(name)}><Text>{tools.includes(name)?'✓ ':''}{name}</Text></Pressable>)}
   {!!tools.length&&<Pressable accessibilityRole="checkbox" accessibilityState={{checked:accepted}} accessibilityLabel="Authorize selected remote programming tools" style={styles.button} onPress={()=>setAccepted(v=>!v)}><Text>{accepted?'✓ ':''}Authorize only these selected tools for the next request, using the stated remote account permissions</Text></Pressable>}
   <Pressable accessibilityRole="checkbox" accessibilityState={{checked:saveHost}} style={styles.button} onPress={()=>setSaveHost(v=>!v)}><Text>{saveHost?'✓ ':''}Save connection details for this conversation (no credential or permission)</Text></Pressable>
   {!!initialHost&&<Pressable accessibilityRole="button" disabled={saving} style={styles.button} onPress={()=>{setSaving(true);void onForget().then(()=>setStatus('Saved connection details removed.')).catch(()=>setStatus('Removal not confirmed.')).finally(()=>setSaving(false))}}><Text>Forget saved connection details</Text></Pressable>}
   <Pressable accessibilityRole="button" disabled={picking||saving} style={styles.button} onPress={()=>void pick()}><Text>{privateKey?'Replace imported private key':'Import private key (optional)'}</Text></Pressable>
   {privateKey!==''&&<Pressable accessibilityRole="button" style={styles.button} onPress={()=>{setPrivateKey('');setPassword('')}}><Text>Forget imported key</Text></Pressable>}
   <TextInput accessibilityLabel="SSH credential" secureTextEntry style={styles.input} value={password} onChangeText={setPassword} autoCapitalize="none" autoCorrect={false} maxLength={4096} placeholder={privateKey?'Key passphrase (if encrypted)':'SSH password'} editable={!picking}/>
   {!!status&&<Text style={styles.note}>{status}</Text>}
   <Pressable accessibilityRole="button" disabled={picking||saving||!!tools.length&&!accepted} style={styles.button} onPress={()=>void select()}><Text>{tools.length?'Use authorized remote tools in next request':'Use remote files in next request'}</Text></Pressable>
   <Pressable accessibilityRole="button" style={styles.button} onPress={onCancel}><Text>Cancel remote workspace</Text></Pressable>
 </View>
}
const styles=StyleSheet.create({form:{gap:10},title:{fontSize:19,fontWeight:'600',color:'#192b43'},note:{fontSize:14,color:'#36485d'},input:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:8,padding:10,color:'#172033',backgroundColor:'#fff'},button:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:8,padding:10,alignItems:'center',backgroundColor:'#fff'}})
