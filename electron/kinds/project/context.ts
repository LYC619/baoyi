import type { ProjectContext } from '../../../src/types/workspace.ts'
import { keys } from '../../workspace/validation.ts'

// Preserve spacing: these are user-authored notes, not identifiers.
function note(value:unknown,label:string,max:number):string {
  if(typeof value!=='string'||value.length>max||value.includes('\0'))throw new Error(label+'无效或超长')
  return value
}
export function validateProjectContext(input:ProjectContext):ProjectContext {
  keys(input,['current','next','version','revision','updatedAt'])
  if(input.version!==1||!Number.isSafeInteger(input.revision)||input.revision<0||input.revision===Number.MAX_SAFE_INTEGER)throw new Error('便签版本无效，请重新载入')
  return {current:note(input.current,'当前情况',4000),next:note(input.next,'下一步',2000),version:1,revision:input.revision,updatedAt:input.updatedAt}
}
