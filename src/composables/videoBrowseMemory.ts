import type {VideoSourceCard,VideoSourceCatalogOption} from '@/types/video-source'
export const videoBrowseMemory = new Map<string,{category:string;keyword:string;page:number;pages:number;total:number;items:VideoSourceCard[];categories:VideoSourceCatalogOption[]}>()
export const videoCrawlerMemory = new Map<string,Awaited<ReturnType<typeof window.baoyi.video.sources.crawlerRun>>>()
