import type { ToolPluginManifest } from '../../../src/types/tool-plugin.ts'

export const VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.mov', '.avi', '.webm', '.ts', '.m4v', '.flv', '.wmv']
export const SUBTITLE_EXTENSIONS = ['.srt', '.ass', '.ssa', '.vtt']

export const BUILTIN_TOOL_PLUGINS: readonly Omit<ToolPluginManifest, 'enabled'>[] = [
  {
    id: 'builtin.video-extract-audio',
    name: '提取音频',
    description: '从本地视频快速提取音频轨，支持 MP3、M4A、FLAC 无损与 WAV，不修改原视频文件。',
    version: '1.0.0',
    author: '抱一内置',
    category: 'audio',
    icon: 'music',
    runner: 'ffmpeg',
    origin: 'builtin',
    input: {
      label: '选择本地视频文件',
      accept: VIDEO_EXTENSIONS,
      kinds: ['video']
    },
    output: {
      template: '{stem}_audio.{format}',
      description: '自动在原文件旁生成同名音频文件（遇重名自动递增编号）'
    },
    params: [
      {
        key: 'format',
        label: '输出音频格式',
        type: 'select',
        default: 'mp3',
        options: [
          { value: 'mp3', label: 'MP3（通用高兼容）' },
          { value: 'm4a', label: 'M4A / AAC（体积小、音质好）' },
          { value: 'flac', label: 'FLAC（无损音质）' },
          { value: 'wav', label: 'WAV（无压缩母带）' }
        ]
      },
      {
        key: 'quality',
        label: '音频码率',
        type: 'select',
        default: '320k',
        showWhen: { key: 'format', equals: 'mp3' },
        options: [
          { value: '320k', label: '极高 320 kbps' },
          { value: '192k', label: '标准 192 kbps' },
          { value: '128k', label: '轻巧 128 kbps' }
        ]
      },
      {
        key: 'aacCopy',
        label: '原音轨直出（若原片为 AAC 音轨则秒级无损提取）',
        type: 'boolean',
        default: false,
        showWhen: { key: 'format', equals: 'm4a' }
      }
    ]
  },
  {
    id: 'builtin.video-compress',
    name: '视频压缩瘦身',
    description: '一键压小本地大体积视频，自由选择编码器、画质档位与分辨率缩放，输出前后体积对比。',
    version: '1.0.0',
    author: '抱一内置',
    category: 'video',
    icon: 'minimize',
    runner: 'ffmpeg',
    origin: 'builtin',
    input: {
      label: '选择要压缩的视频文件',
      accept: VIDEO_EXTENSIONS,
      kinds: ['video']
    },
    output: {
      template: '{stem}_compressed.mp4',
      description: '输出全新的 MP4 压缩文件，原视频完好保留'
    },
    params: [
      {
        key: 'codec',
        label: '视频编码格式',
        type: 'select',
        default: 'h264',
        options: [
          { value: 'h264', label: 'H.264（通用兼容性最好）' },
          { value: 'h265', label: 'H.265 / HEVC（体积更小，压制略慢）' }
        ]
      },
      {
        key: 'quality',
        label: '压缩画质档位',
        type: 'select',
        default: 'balanced',
        options: [
          { value: 'high', label: '高画质优先（CRF 20）' },
          { value: 'balanced', label: '均衡推荐（CRF 24）' },
          { value: 'small', label: '极致省空间（CRF 28）' }
        ]
      },
      {
        key: 'resolution',
        label: '目标分辨率',
        type: 'select',
        default: 'original',
        options: [
          { value: 'original', label: '保持原始分辨率' },
          { value: '1080p', label: '限制最高 1080p（按比例缩放）' },
          { value: '720p', label: '限制最高 720p（按比例缩放）' }
        ]
      },
      {
        key: 'audioBitrate',
        label: '音轨处理',
        type: 'select',
        default: '128k',
        options: [
          { value: 'copy', label: '保留原音轨不重编码' },
          { value: '192k', label: 'AAC 192 kbps' },
          { value: '128k', label: 'AAC 128 kbps（推荐）' }
        ]
      }
    ]
  },
  {
    id: 'builtin.video-add-subtitle',
    name: '视频加字幕',
    description: '把本地 SRT / ASS / VTT 字幕封装为软字幕（秒级无损），或永久烧录为硬字幕兼容任意设备。',
    version: '1.0.0',
    author: '抱一内置',
    category: 'subtitle',
    icon: 'captions',
    runner: 'ffmpeg',
    origin: 'builtin',
    input: {
      label: '选择本地视频文件',
      accept: VIDEO_EXTENSIONS,
      kinds: ['video']
    },
    output: {
      template: '{stem}_subtitled.{container}',
      description: '自动保留原视频，输出带字幕的新文件'
    },
    params: [
      {
        key: 'subtitleFile',
        label: '字幕文件（.srt / .ass / .vtt）',
        type: 'file',
        default: '',
        required: true,
        accept: SUBTITLE_EXTENSIONS,
        placeholder: '请选择要挂载或烧录的字幕文件'
      },
      {
        key: 'mode',
        label: '合成方式',
        type: 'select',
        default: 'soft',
        options: [
          { value: 'soft', label: '软字幕无损封装（秒级完成，画质零损耗）' },
          { value: 'hard', label: '硬字幕永久烧录（手机/网页/任意播放器必显）' }
        ]
      },
      {
        key: 'container',
        label: '软字幕封装容器',
        type: 'select',
        default: 'mkv',
        showWhen: { key: 'mode', equals: 'soft' },
        options: [
          { value: 'mkv', label: 'MKV（原生支持 ASS 特效与 SRT，推荐）' },
          { value: 'mp4', label: 'MP4（转为通用文本字幕轨）' }
        ]
      },
      {
        key: 'fontSize',
        label: '烧录字号（仅对 SRT 生效，ASS 保留原样式）',
        type: 'number',
        default: 22,
        min: 12,
        max: 48,
        step: 1,
        showWhen: { key: 'mode', equals: 'hard' }
      }
    ]
  },
  {
    id: 'builtin.video-trim-clip',
    name: '视频片段截取',
    description: '按起止时间精准裁出精彩片段，支持秒级无损快剪或帧级精准重编码剪切。',
    version: '1.0.0',
    author: '抱一内置',
    category: 'video',
    icon: 'scissors',
    runner: 'ffmpeg',
    origin: 'builtin',
    input: {
      label: '选择本地视频文件',
      accept: VIDEO_EXTENSIONS,
      kinds: ['video']
    },
    output: {
      template: '{stem}_clip.mp4',
      description: '截取结果保存为全新 MP4 片段，原视频不受影响'
    },
    params: [
      {
        key: 'startTime',
        label: '开始时间（如 00:00:05 或 5）',
        type: 'text',
        default: '00:00:00',
        required: true,
        placeholder: '00:00:00'
      },
      {
        key: 'duration',
        label: '截取时长（秒，或 HH:MM:SS）',
        type: 'text',
        default: '00:00:30',
        required: true,
        placeholder: '00:00:30'
      },
      {
        key: 'mode',
        label: '剪切模式',
        type: 'select',
        default: 'fast',
        options: [
          { value: 'fast', label: '无损快剪（秒级完成，按关键帧对齐）' },
          { value: 'accurate', label: '精准重编码（精确到每一帧）' }
        ]
      }
    ]
  }
]

/** 提供给用户一键生成、直接验证外置 DIY 插件能力的示例清单（视频转 GIF 动图） */
export const SAMPLE_DIY_PLUGIN_MANIFEST = {
  id: 'diy.video-to-gif',
  name: '视频转 GIF 动图（DIY 示例）',
  description: '外置声明式插件示例：从本地视频快速截取并转换成轻巧循环 GIF 动图，可直接编辑 plugin.json 自定义参数。',
  version: '1.0.0',
  author: '本地自定义',
  category: 'video',
  icon: 'film',
  runner: 'ffmpeg',
  input: {
    label: '选择本地视频文件',
    accept: VIDEO_EXTENSIONS,
    kinds: ['video']
  },
  output: {
    template: '{stem}_preview.gif',
    description: '在原视频旁生成同名 GIF 动图'
  },
  params: [
    {
      key: 'startTime',
      label: '开始时间',
      type: 'text',
      default: '00:00:00',
      required: true,
      placeholder: '00:00:00'
    },
    {
      key: 'duration',
      label: '动图时长（秒）',
      type: 'number',
      default: 4,
      min: 1,
      max: 20,
      step: 1
    },
    {
      key: 'fps',
      label: '帧率（FPS）',
      type: 'select',
      default: '10',
      options: [
        { value: '8', label: '8 FPS（最省体积）' },
        { value: '10', label: '10 FPS（均衡）' },
        { value: '15', label: '15 FPS（更顺滑）' }
      ]
    },
    {
      key: 'width',
      label: '宽度（像素）',
      type: 'select',
      default: '480',
      options: [
        { value: '360', label: '360 px（表情包尺寸）' },
        { value: '480', label: '480 px（推荐）' },
        { value: '640', label: '640 px（高清）' }
      ]
    }
  ],
  args: [
    '-ss',
    '{param.startTime}',
    '-t',
    '{param.duration}',
    '-i',
    '{input}',
    '-vf',
    'fps={param.fps},scale={param.width}:-1:flags=lanczos',
    '-loop',
    '0',
    '{output}'
  ]
} as const
