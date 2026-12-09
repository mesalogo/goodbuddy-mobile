import { z } from 'zod'
import type { LocalMaterials } from './local-materials'

const reading = z.object({
  observedAtMs:z.number().int().positive().max(8.64e15),
  elapsedRealtimeMs:z.number().int().nonnegative().safe(),
  sampleDurationMs:z.number().int().nonnegative().max(30000),
  androidApi:z.number().int().min(24).max(1000),
  model:z.string().min(1).max(256).refine(s=>!/\p{Cc}/u.test(s)),
  batteryPercent:z.number().finite().min(0).max(100).nullable(),
  powerSource:z.enum(['none','ac','usb','wireless']).nullable(),
  interactive:z.boolean().nullable()
}).strict().refine(r=>r.sampleDurationMs<=r.elapsedRealtimeMs)

export type NodeObservationPort = {observe():Promise<unknown>}

/** An app-local point observation, not a Praxis node identity or route/authorization. */
export async function saveNodeObservation(input:{
  port:NodeObservationPort;store:Pick<LocalMaterials,'importFile'>;conversationId:string;id:string
}){
  const r=reading.parse(await input.port.observe())
  const {observedAtMs,...sample}=r
  const report={
    method:'android-local-node-observation/v1',
    observedAt:new Date(observedAtMs).toISOString(),
    source:'Android ACTION_BATTERY_CHANGED, PowerManager.isInteractive, Build and SystemClock',
    scope:'Current app device only; model is not a unique node identity. Null means unavailable or unrecognized. Battery broadcast may be cached. No remote reachability, wakefulness, lock, authorization, execution readiness or continuous uptime established.',
    ...sample
  }
  const bytes=new TextEncoder().encode(JSON.stringify(report,null,2)+'\n')
  return input.store.importFile(input.id,input.conversationId,'Node-observation-'+input.id+'.txt','text/plain',bytes)
}
