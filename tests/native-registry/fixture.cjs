// Disposable read-only SFTP fixture. No file access on the server except
// the test payload and ephemeral test key passed by the runner; no exec.
const {Server,utils}=require(process.env.SSH2_MODULE||'ssh2')
const fs=require('node:fs')
const assert=require('node:assert/strict')
const {OPEN_MODE,STATUS_CODE:S}=utils.sftp
const [dir,mode,credential]=process.argv.slice(2)
const payload=fs.readFileSync(dir+'/payload.json')
const home='/fixture-home',parent=home+'/.goodbuddy',agent=parent+'/agent',registry=agent+'/registry.json'
const dirs=new Set([home,parent,agent])
const log=[]
const attrs=(type,size)=>({mode:type|0o600,size,uid:1000,gid:1000,atime:0,mtime:0})
let reads=0,auth=0,sessions=0,opened=0,closed=0
const server=new Server({hostKeys:[fs.readFileSync(dir+'/key')]},client=>{
 sessions++
 client.on('error',()=>{})
 client.on('authentication',ctx=>{
   if(ctx.method==='password'&&ctx.username==='fixture'&&ctx.password===credential){auth++;ctx.accept()}else ctx.reject(['password'])
 }).on('ready',()=>client.on('session',accept=>{
   const session=accept()
   session.on('exec',(_,reject)=>{log.push('exec-denied');reject?.()})
   session.on('sftp',accept=>{
     const s=accept(),handle=Buffer.from('registry-handle')
     s.on('REALPATH',(id,path)=>{
       log.push('realpath:'+path)
       if(path===''||path==='.'||path===home||path===home+'/.')s.name(id,[{filename:home,longname:home,attrs:attrs(0o040000,0)}])
       else if(path===registry)s.name(id,[{filename:mode==='redirect'?home+'/different.json':registry,longname:registry,attrs:attrs(0o100000,payload.length)}])
       else s.status(id,S.NO_SUCH_FILE)
     })
     function stat(id,path){
       log.push('stat:'+path)
       if(dirs.has(path))s.attrs(id,attrs(mode==='ancestor-link'&&path===agent?0o120000:0o040000,0))
       else if(path!==registry||mode==='missing')s.status(id,S.NO_SUCH_FILE)
       else s.attrs(id,attrs(mode==='file-link'?0o120000:mode==='directory'?0o040000:0o100000,mode==='oversize'?1048577:mode==='empty'?0:mode==='size-change'&&reads>0?payload.length+1:payload.length))
     }
     s.on('LSTAT',stat);s.on('STAT',stat)
     s.on('OPEN',(id,path,flags)=>{
       log.push('open:'+path+':'+flags)
       if(path!==registry||flags!==OPEN_MODE.READ){s.status(id,S.PERMISSION_DENIED);return}
       opened++;s.handle(id,handle)
     })
     s.on('FSTAT',(id,h)=>{assert.ok(h.equals(handle));s.attrs(id,attrs(0o100000,payload.length))})
     s.on('READ',(id,h,offset,length)=>{
       assert.ok(h.equals(handle));reads++
       const data=mode==='short'?payload.subarray(0,Math.max(0,payload.length-1)):payload
       if(offset>=data.length)s.status(id,S.EOF)
       else s.data(id,data.subarray(offset,offset+length))
     })
     s.on('CLOSE',(id,h)=>{assert.ok(h.equals(handle));closed++;s.status(id,S.OK)})
     for(const name of ['WRITE','REMOVE','MKDIR','RMDIR','RENAME','SETSTAT','FSETSTAT','SYMLINK']){
       s.on(name,(id)=>{log.push('mutation-denied:'+name);s.status(id,S.PERMISSION_DENIED)})
     }
   })
 })).on('close',()=>{fs.writeFileSync(dir+'/evidence.json',JSON.stringify({mode,auth,sessions,opened,closed,reads,log}));server.close()})
})
server.on('close',()=>clearTimeout(deadline))
const deadline=setTimeout(()=>{console.error('Fixture deadline exceeded');process.exit(1)},20000)
server.listen(0,'127.0.0.1',()=>fs.writeFileSync(dir+'/port',String(server.address().port)))
