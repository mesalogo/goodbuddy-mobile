import {z} from 'zod'

export const modelFailureCodeSchema=z.enum(['invalid-request','http','transport','protocol','provider-error','unsupported-output','interrupted','cancelled','local-execution'])
export type ModelFailureCode=z.infer<typeof modelFailureCodeSchema>
export const modelDiagnosticSchema=z.object({
  code:modelFailureCodeSchema,
  httpStatus:z.number().int().min(100).max(599).optional()
}).strict().refine(v=>v.httpStatus===undefined||v.code==='http')
export type ModelDiagnostic=z.infer<typeof modelDiagnosticSchema>

export function modelDiagnostic(code:unknown,httpStatus?:unknown):ModelDiagnostic{
  const parsed=modelFailureCodeSchema.safeParse(code)
  const normalized=parsed.success?parsed.data:'local-execution'
  return modelDiagnosticSchema.parse({code:normalized,...(normalized==='http'&&typeof httpStatus==='number'&&Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599?{httpStatus}:{})})
}
