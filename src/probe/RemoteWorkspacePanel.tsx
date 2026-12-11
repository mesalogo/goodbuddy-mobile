import {useState,useEffect,useRef} from 'react'
import {View,Text,TextInput,Pressable,StyleSheet,AppState,Alert} from 'react-native'
import * as DocumentPicker from 'expo-document-picker'
import {File} from 'expo-file-system'
import {remoteReadConfigSchema,programmingToolNames,type RemoteHostConfig,type RemoteReadConfig} from './remote-workspace'
import * as Crypto from 'expo-crypto'
import {managedHostInputSchema,hostInput,snapshot,type ManagedHost,type ManagedHostSnapshot} from './managed-host'
import {readInstallationExpectation,type InstallationExpectation} from './installation-expectation'
import type {ChatStore} from './direct-chat-store'
type HostStore=ChatStore['managedHosts']
type Binding=Awaited<ReturnType<HostStore['binding']>>
export type RemoteWorkspaceSelection={config:RemoteReadConfig;password:string;privateKey:string;saveHost:boolean;managedHost?:ManagedHostSnapshot}
export function RemoteWorkspacePanel({onSelect,onCancel,initialHost,onForget,hosts,initialHosts,initialBinding}:{onSelect:(selection:RemoteWorkspaceSelection)=>Promise<void>;onCancel:()=>void;initialHost:RemoteHostConfig|null;onForget:()=>Promise<void>;hosts:HostStore;initialHosts:ManagedHost[];initialBinding:Binding}){
 const blank={host:'',port:'22',user:'',hostKey:'',installationId:'',binaryDigest:'',root:'',paths:''}
 const draftFor=(host:ManagedHost,root='')=>{const {name:_,installationExpectation:__,...identity}=hostInput(host);return {...identity,port:String(identity.port),root,paths:''}}
 const [binding,setBinding]=useState(initialBinding)
 const [library,setLibrary]=useState(initialHosts)
 const [managed,setManaged]=useState<ManagedHost|null>(initialBinding?.host??null)
 const [editing,setEditing]=useState(false)
 const [name,setName]=useState(initialBinding?.host?.name??'')
 const [identityAccepted,setIdentityAccepted]=useState(false)
 const [registryText,setRegistryText]=useState('')
 const [expectation,setExpectation]=useState<InstallationExpectation|undefined>(initialBinding?.host?.installationExpectation)
 const [draft,setDraft]=useState(initialBinding?initialBinding.host?draftFor(initialBinding.host,initialBinding.stale?'':initialBinding.root):blank:initialHost?{...initialHost,port:String(initialHost.port),paths:''}:blank)
 const alive=useRef(true),epoch=useRef(0),locked=useRef(false)
 const [password,setPassword]=useState('')
 const [privateKey,setPrivateKey]=useState('')
 const [status,setStatus]=useState('')
 const [picking,setPicking]=useState(false)
 const [tools,setTools]=useState<(typeof programmingToolNames)[number][]>([])
 const [accepted,setAccepted]=useState(false)
 const [saveHost,setSaveHost]=useState(false)
 const [saving,setSaving]=useState(false)
 useEffect(()=>{alive.current=true;const sub=AppState.addEventListener('change',state=>{if(state!=='active'){epoch.current++;setPassword('');setPrivateKey('');setTools([]);setAccepted(false);setIdentityAccepted(false)}});return ()=>{alive.current=false;epoch.current++;sub.remove()}},[])
 const clearGrant=()=>{setPassword('');setPrivateKey('');setTools([]);setAccepted(false);setIdentityAccepted(false);setSaveHost(false)}
 const choose=(host:ManagedHost)=>{if(locked.current)return;clearGrant();setManaged(host);setEditing(false);setName(host.name);setRegistryText('');setExpectation(host.installationExpectation);setDraft(draftFor(host,binding?.hostId===host.id&&binding.revision===host.revision&&binding.hostKeyGeneration===host.hostKeyGeneration&&!binding.stale?binding.root:''));setStatus('Host selected; review workspace and grant separately.')}
 const oneOff=()=>{if(locked.current)return;clearGrant();setManaged(null);setEditing(false);setName('');setRegistryText('');setExpectation(undefined);setDraft(blank);setStatus('One-request connection; no saved Host selected.')}
 const changeHost=async()=>{
   if(locked.current||!identityAccepted||registryText.trim())return
   const {root:_,paths:__,port,...identity}=draft
   const parsed=managedHostInputSchema.safeParse({...identity,port:Number(port),name,...(expectation?{installationExpectation:expectation}:{})})
   if(!parsed.success){setStatus('Check all Host identity fields and name.');return}
   const start=epoch.current;locked.current=true;setSaving(true)
   try{
     const saved=managed?await hosts.update(snapshot(managed),parsed.data):await hosts.create(Crypto.randomUUID(),parsed.data)
     const rows=await hosts.list()
     if(!alive.current||epoch.current!==start||AppState.currentState!=='active')return
     setLibrary(rows);clearGrant();setManaged(saved);setEditing(false);setName(saved.name)
     setDraft(draftFor(saved));setRegistryText('');setExpectation(saved.installationExpectation);setStatus('Host expectations saved. Review workspace and authenticate before use.')
   }catch{if(alive.current)setStatus('Host change was not confirmed. Reopen to review current identity.')}
   finally{locked.current=false;if(alive.current)setSaving(false)}
 }
 const reviewRegistry=async()=>{
   if(locked.current||managed&&!editing)return
   const start=epoch.current;locked.current=true;setSaving(true);setIdentityAccepted(false)
   try{
     const next=await readInstallationExpectation(registryText,v=>Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256,v))
     if(!alive.current||epoch.current!==start||AppState.currentState!=='active')return
     setExpectation(next);setDraft(d=>({...d,installationId:next.current.installationId,binaryDigest:'sha256:'+next.current.manifestSha256}));setRegistryText('')
     setAccepted(false);setStatus('Registry current entry reviewed. Verify independently and save Host expectations.')
   }catch{if(alive.current)setStatus('Registry not accepted: requires a compatible current installation with manifest identity and explicit protocol. No Host change saved.')}
   finally{locked.current=false;if(alive.current)setSaving(false)}
 }
 const removeHost=()=>{const target=managed;if(!target||locked.current)return
   Alert.alert('Remove managed Host?', 'Remove its saved identity and invalidate existing conversation references. Existing chat receipts remain. Nothing is removed from the remote machine.',[
     {text:'Cancel',style:'cancel'},{text:'Remove Host',style:'destructive',onPress:()=>{
       if(locked.current||AppState.currentState!=='active')return
       const start=epoch.current;locked.current=true;setSaving(true)
       void (async()=>{await hosts.remove(snapshot(target));const rows=await hosts.list();if(!alive.current||epoch.current!==start)return;setLibrary(rows);if(binding?.hostId===target.id)setBinding({...binding,host:null,stale:true});clearGrant();setManaged(null);setEditing(false);setName('');setRegistryText('');setExpectation(undefined);setDraft(blank);setStatus('Managed Host removed; old references cannot reconnect.')})().catch(()=>{if(alive.current)setStatus('Removal not confirmed; reopen Host settings.')}).finally(()=>{locked.current=false;if(alive.current)setSaving(false)})
     }}
   ])
 }
 const toggle=(name:(typeof programmingToolNames)[number])=>{setTools(t=>t.includes(name)?t.filter(n=>n!==name):[...t,name]);setAccepted(false)}

 const fields=[['host','SSH host'],['port','SSH port'],['user','SSH user'],['hostKey','Pinned SSH host key (SHA256:...)'],['installationId','Installed Agent ID'],['binaryDigest','Installed Agent binary digest (sha256:...)'],['root','Canonical remote workspace root'],['paths','Allowed relative file paths (one per line)']] as const
 async function pick(){
   const start=epoch.current;setPicking(true);setStatus('');setPrivateKey('');setPassword('')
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
       if(alive.current&&epoch.current===start)setPrivateKey(text)
     }finally{bytes.fill(0)}
     setStatus('Private key loaded for this request only.')
   }catch{setStatus('Could not read a private key. No key was saved.')}
   finally{setPicking(false)}
 }
 const select=async()=>{
   const parsed=remoteReadConfigSchema.safeParse({...draft,port:Number(draft.port),paths:tools.length?[]:draft.paths.split(/\r?\n/u).filter(Boolean),...(tools.length?{programmingTools:tools}:{})})
   if(locked.current||editing||registryText.trim())return
   if(expectation&&!managed){setStatus('Save the reviewed registry expectation as a managed Host before use.');return}
   if(!parsed.success||(!password&&!privateKey)){setStatus('Check host, independently verified SSH fingerprint, installation digest, exact workspace, file paths and credential.');return}
   if(tools.length&&!accepted){setStatus('Confirm this request’s exact tool permissions first.');return}
   locked.current=true;setSaving(true)
   try{await onSelect({config:parsed.data,password,privateKey,saveHost,...(managed?{managedHost:snapshot(managed)}:{})});setPassword('');setPrivateKey('')}
   catch{setStatus('Could not confirm local Host configuration. No remote request was sent.')}
   finally{locked.current=false;if(alive.current)setSaving(false)}

 }
 return <View style={styles.form}>
   <Text style={styles.title}>Remote workspace · one request</Text>
   <Text style={styles.note}>Connect to an existing GoodBuddy Agent over SSH. Verify the host fingerprint and installed binary digest independently before connecting. No host provisioning or automatic trust. Default: read only the listed files. The optional programming capabilities below grant broader access for one request. The chosen model receives results. Credentials are not saved. Programming output may be retained locally in this conversation (up to 1 MiB per request); saved copies can be removed. A later model request does not automatically receive them.</Text>
   <Text style={styles.title}>Managed Hosts</Text>
   <Text style={styles.note}>Saved Host identities are reusable across conversations. Managed requests require the current registry from the authenticated SSH account before attach and again after Agent status; a change or mismatch stops workspace access. Fingerprints and installed Agent identities must be independently checked; saving them does not authenticate or install anything. No credentials or tool grants are saved.</Text>
   {binding?.stale&&<Text style={styles.note}>Saved conversation Host changed or was removed. Review an existing Host or enter a new one and confirm the workspace again.</Text>}
   {library.map(h=><Pressable key={h.id} accessibilityRole="button" accessibilityLabel={'Select managed Host '+h.name} disabled={saving||picking} style={styles.button} onPress={()=>choose(h)}><Text>{managed?.id===h.id?'✓ ':''}{h.name} · {h.host}:{h.port} · revision {h.revision}</Text></Pressable>)}
   <Pressable accessibilityRole="button" disabled={saving||picking} style={styles.button} onPress={oneOff}><Text>Use one-request connection</Text></Pressable>
   {managed&&!editing?<View style={{gap:4}}>
      <Text selectable style={styles.note}>Managed Host: {managed.name} · revision {managed.revision} · key generation {managed.hostKeyGeneration}</Text>
      <Pressable accessibilityRole="button" disabled={saving||picking} style={styles.button} onPress={()=>{clearGrant();setEditing(true)}}><Text>Edit managed Host</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={saving||picking} style={styles.button} onPress={removeHost}><Text>Remove managed Host</Text></Pressable>
   </View>:<>
     <TextInput accessibilityLabel="Managed Host name" style={styles.input} value={name} maxLength={120} editable={!saving&&!picking} onChangeText={v=>{setName(v);setIdentityAccepted(false)}} placeholder="Name for reusable Host"/>
     <Pressable accessibilityRole="checkbox" accessibilityLabel="Confirm declared Host identity" accessibilityState={{checked:identityAccepted}} disabled={saving||picking} style={styles.button} onPress={()=>setIdentityAccepted(v=>!v)}><Text>{identityAccepted?'✓ ':''}I have independently checked the intended Host fingerprint and installed Agent identity</Text></Pressable>
     <Pressable accessibilityRole="button" disabled={!identityAccepted||saving||picking||!!registryText.trim()} style={styles.button} onPress={()=>void changeHost()}><Text>{managed?'Save managed Host changes':'Save as managed Host'}</Text></Pressable>
   </>}
   <Text style={styles.title}>Agent installation expectation</Text>
   <Text style={styles.note}>Paste a copy of the Desktop installation registry JSON to review its current entry. This is locally supplied metadata, not a remote registry read, signed bundle verification or installation. The candidate is never selected automatically. The remote current entry and observed Agent must match the saved version, architecture, protocol and manifest identity before workspace access.</Text>
   {expectation&&<View style={{gap:3}}><Text selectable style={styles.note}>Imported registry expectation: {expectation.current.agentVersion} · {expectation.current.arch} · protocol {expectation.current.protocol?.major}.{expectation.current.protocol?.minor}</Text><Text selectable style={styles.note}>Pasted registry text SHA-256: {expectation.registrySha256}</Text>{(!managed||editing)&&<Pressable accessibilityRole="button" disabled={saving||picking} style={styles.button} onPress={()=>{setExpectation(undefined);setIdentityAccepted(false)}}><Text>Clear imported registry expectation</Text></Pressable>}</View>}
   {(!managed||editing)&&<>
     <TextInput accessibilityLabel="Installation registry JSON" style={styles.input} multiline maxLength={65536} editable={!saving&&!picking} value={registryText} autoCapitalize="none" autoCorrect={false} onChangeText={v=>{setRegistryText(v);setIdentityAccepted(false)}} placeholder="Paste registry.json (current entry)"/>
     {!!registryText&&<Pressable accessibilityRole="button" disabled={saving||picking} style={styles.button} onPress={()=>{setRegistryText('');setIdentityAccepted(false)}}><Text>Discard unreviewed registry text</Text></Pressable>}
     <Pressable accessibilityRole="button" disabled={saving||picking||!registryText.trim()} style={styles.button} onPress={()=>void reviewRegistry()}><Text>Review current installation entry</Text></Pressable>
   </>}
   {fields.filter(([key])=>key!=='paths'||tools.length===0).map(([key,label])=><View key={key} style={{gap:4}}><Text style={styles.note}>{label}</Text><TextInput accessibilityLabel={label} style={styles.input} value={draft[key]} onChangeText={value=>{setDraft(d=>({...d,[key]:value}));setAccepted(false);setIdentityAccepted(false);if(key!=='root'&&key!=='paths')setExpectation(undefined)}} autoCapitalize="none" autoCorrect={false} multiline={key==='paths'} maxLength={key==='paths'?4096:key==='root'?4096:512} editable={!picking&&!saving&&(!managed||editing||key==='root'||key==='paths')}/></View>)}
   <Text style={styles.title}>Optional programming capabilities</Text>
   <Text style={styles.note}>Selecting any capability also allows reading any workspace-relative file. Search runs native rg arguments with remote user permissions (including possible access outside the root). Patch can add, change or delete workspace files. Process execution runs commands as the remote user, not in a sandbox. Subagent delegation makes additional requests to the same model (provider charges may apply), inherits only the selected tools, and cannot delegate again. One child per foreground request.</Text>
   {programmingToolNames.map(name=><Pressable key={name} accessibilityRole="checkbox" accessibilityState={{checked:tools.includes(name)}} accessibilityLabel={'Enable '+name} disabled={editing||saving||picking} style={styles.button} onPress={()=>toggle(name)}><Text>{tools.includes(name)?'✓ ':''}{name}</Text></Pressable>)}
   {!!tools.length&&<Pressable accessibilityRole="checkbox" accessibilityState={{checked:accepted}} accessibilityLabel="Authorize selected remote programming tools" style={styles.button} onPress={()=>setAccepted(v=>!v)}><Text>{accepted?'✓ ':''}Authorize only these selected tools for the next request, using the stated remote account permissions</Text></Pressable>}
   <Pressable accessibilityRole="checkbox" accessibilityState={{checked:saveHost}} style={styles.button} onPress={()=>setSaveHost(v=>!v)}><Text>{saveHost?'✓ ':''}{managed?'Save Host reference and workspace for this conversation (no permission)':'Save connection details for this conversation (no credential or permission)'}</Text></Pressable>
   {(!!initialHost||!!binding)&&<Pressable accessibilityRole="button" disabled={saving||picking} style={styles.button} onPress={()=>{if(locked.current)return;locked.current=true;setSaving(true);void onForget().then(()=>{setBinding(null);setStatus('Saved connection details removed.')}).catch(()=>setStatus('Removal not confirmed.')).finally(()=>{locked.current=false;if(alive.current)setSaving(false)})}}><Text>Forget saved connection details</Text></Pressable>}
   <Pressable accessibilityRole="button" disabled={editing||picking||saving} style={styles.button} onPress={()=>void pick()}><Text>{privateKey?'Replace imported private key':'Import private key (optional)'}</Text></Pressable>
   {privateKey!==''&&<Pressable accessibilityRole="button" style={styles.button} onPress={()=>{setPrivateKey('');setPassword('')}}><Text>Forget imported key</Text></Pressable>}
   <TextInput accessibilityLabel="SSH credential" secureTextEntry style={styles.input} value={password} onChangeText={setPassword} autoCapitalize="none" autoCorrect={false} maxLength={4096} placeholder={privateKey?'Key passphrase (if encrypted)':'SSH password'} editable={!picking&&!saving&&!editing}/>
   {!!status&&<Text style={styles.note}>{status}</Text>}
   <Pressable accessibilityRole="button" disabled={editing||picking||saving||!!registryText.trim()||!!tools.length&&!accepted} style={styles.button} onPress={()=>void select()}><Text>{tools.length?'Use authorized remote tools in next request':'Use remote files in next request'}</Text></Pressable>
   <Pressable accessibilityRole="button" style={styles.button} onPress={onCancel}><Text>Cancel remote workspace</Text></Pressable>
 </View>
}
const styles=StyleSheet.create({form:{gap:10},title:{fontSize:19,fontWeight:'600',color:'#192b43'},note:{fontSize:14,color:'#36485d'},input:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:8,padding:10,color:'#172033',backgroundColor:'#fff'},button:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:8,padding:10,alignItems:'center',backgroundColor:'#fff'}})
