import { imageSourceFetch } from '../../services/network/proxy.ts'

export function createImageSourceFetch(): (url:string,init?:RequestInit)=>Promise<Response> {
  return (url,init)=>imageSourceFetch(url,init)
}
