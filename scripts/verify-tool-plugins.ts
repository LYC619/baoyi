import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initSchema } from '../electron/services/storage/schema.ts'
import { KINDS } from '../electron/kinds/index.ts'
import { VAULT_ASSET_DIRS } from '../electron/services/storage/vault.ts'
import {
  createSampleExternalPlugin,
  importExternalPluginFromFile,
  listAllToolPlugins,
  removeExternalPlugin,
  setPluginEnabled,
  validateExternalManifest
} from '../electron/services/plugins/registry.ts'
import { ToolPluginService } from '../electron/services/plugins/runner.ts'
import { locateFfmpeg } from '../electron/kinds/video/download/ffmpeg.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baoyi-tool-plugins-'))
const vaultDir = path.join(root, 'vault')
const mediaDir = path.join(root, 'media')
fs.mkdirSync(vaultDir, { recursive: true })
fs.mkdirSync(mediaDir, { recursive: true })

let passed = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  passed++
  console.log('PASS ' + name)
}

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  initSchema(db, KINDS)
  return db
}

function findLocalFfmpeg(): string | null {
  const configured = process.env.BAOYI_TEST_FFMPEG || ''
  if (configured && fs.existsSync(configured)) {
    try {
      const hit = locateFfmpeg(configured)
      if (hit) return hit
    } catch { /* fallback to auto-detect */ }
  }
  return locateFfmpeg('')
}

try {
  await check('vault asset list includes plugins dir and manifest validator blocks unsafe external definitions', () => {
    assert.ok((VAULT_ASSET_DIRS as readonly string[]).includes('plugins'))

    const valid = validateExternalManifest({
      id: 'diy.fast-remux',
      name: '快速封装 MP4',
      description: '无损封装视频容器',
      version: '1.0.0',
      author: '测试作者',
      category: 'video',
      icon: 'film',
      runner: 'ffmpeg',
      input: { label: '视频文件', accept: ['.mkv', '.mp4'] },
      output: { template: '{stem}_remux.mp4' },
      params: [],
      args: ['-i', '{input}', '-c', 'copy', '{output}']
    })
    assert.equal(valid.id, 'diy.fast-remux')
    assert.equal(valid.origin, 'external')

    assert.throws(() => validateExternalManifest({ ...valid, id: 'builtin.hijack' }), /builtin\./)
    assert.throws(() => validateExternalManifest({ ...valid, id: '../escape' }), /只能包含/)
    assert.throws(() => validateExternalManifest({ ...valid, runner: 'bash' }), /不支持/)
    assert.throws(
      () => validateExternalManifest({ ...valid, output: { template: '../evil.mp4' } }),
      /不能包含路径分隔符/
    )
    assert.throws(
      () => validateExternalManifest({ ...valid, args: ['-protocol_whitelist', 'all', '-i', '{input}', '{output}'] }),
      /受限的选项|已拦截/
    )
    assert.throws(
      () => validateExternalManifest({ ...valid, args: ['-i', 'http://127.0.0.1/a', '{input}', '{output}'] }),
      /选项 -i|已拦截/
    )
    assert.throws(
      () => validateExternalManifest({ ...valid, args: ['-i', '{input}'] }),
      /\{output\}/
    )
  })

  await check('registry lists 4 built-in plugins, supports toggle, sample DIY creation, import and removal', () => {
    const db = makeDb()
    const initial = listAllToolPlugins(db, vaultDir)
    assert.equal(initial.length, 4)
    assert.ok(initial.every((p) => p.origin === 'builtin' && p.enabled))

    setPluginEnabled(db, 'builtin.video-compress', false)
    assert.equal(listAllToolPlugins(db, vaultDir).find((p) => p.id === 'builtin.video-compress')?.enabled, false)
    setPluginEnabled(db, 'builtin.video-compress', true)

    const sample1 = createSampleExternalPlugin(db, vaultDir)
    assert.equal(sample1.created, true)
    assert.equal(sample1.plugin.id, 'diy.video-to-gif')
    assert.equal(listAllToolPlugins(db, vaultDir).length, 5)

    const sample2 = createSampleExternalPlugin(db, vaultDir)
    assert.equal(sample2.created, false)

    const customSrc = path.join(root, 'custom.json')
    fs.writeFileSync(
      customSrc,
      JSON.stringify({
        id: 'diy.mute-video',
        name: '去除视频声音',
        description: '移除音轨保留原画质',
        version: '1.0.0',
        author: 'DIY',
        category: 'audio',
        icon: 'music',
        runner: 'ffmpeg',
        input: { label: '视频文件', accept: ['.mp4'] },
        output: { template: '{stem}_muted.mp4' },
        params: [],
        args: ['-i', '{input}', '-c:v', 'copy', '-an', '{output}']
      })
    )
    const imported = importExternalPluginFromFile(db, vaultDir, customSrc)
    assert.equal(imported.id, 'diy.mute-video')
    assert.equal(listAllToolPlugins(db, vaultDir).length, 6)

    assert.throws(() => removeExternalPlugin(db, vaultDir, 'builtin.video-extract-audio'), /内置插件不能删除/)
    removeExternalPlugin(db, vaultDir, 'diy.mute-video')
    assert.equal(listAllToolPlugins(db, vaultDir).length, 5)
    db.close()
  })

  const ffmpeg = findLocalFfmpeg()
  if (!ffmpeg) {
    console.log('SKIP real FFmpeg pipeline checks: local ffmpeg not detected')
  } else {
    await check('real FFmpeg executes extract-audio, compress, soft/hard Chinese subtitles, trim, DIY GIF and safe undo', async () => {
      const db = makeDb()
      createSampleExternalPlugin(db, vaultDir)
      const events: Array<{ id: string; status: string; progress: number }> = []
      const service = new ToolPluginService({
        getDb: () => db,
        getVaultDir: () => vaultDir,
        getFfmpegConfig: () => ffmpeg,
        getProtectedRoots: () => [vaultDir],
        onProgress: (j) => events.push({ id: j.id, status: j.status, progress: j.progress })
      })

      // 生成 2 秒带画面+音轨的合成测试视频（含中文与空格路径）
      const sampleVideo = path.join(mediaDir, '测试视频 [样例 01].mp4')
      execFileSync(
        ffmpeg,
        [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=24',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
          sampleVideo
        ],
        { windowsHide: true }
      )
      const originalBytes = fs.readFileSync(sampleVideo)

      // 生成含中文路径与方括号的 SRT 字幕文件（专门检验 Windows 烧录转义不踩坑）
      const sampleSrt = path.join(mediaDir, '中文字幕 [测试].srt')
      fs.writeFileSync(sampleSrt, '1\n00:00:00,000 --> 00:00:01,800\n抱一本地字幕测试\n', 'utf8')

      // 1. 提取音频 (MP3)
      const audioJob = await service.run({
        pluginId: 'builtin.video-extract-audio',
        inputPath: sampleVideo,
        params: { format: 'mp3', quality: '192k', aacCopy: false }
      })
      assert.equal(audioJob.status, 'completed')
      assert.ok(audioJob.outputPath.endsWith('.mp3'))
      assert.ok(fs.statSync(audioJob.outputPath).size > 500)

      // 2. 视频压缩瘦身 (H.264 + 720p)
      const compressJob = await service.run({
        pluginId: 'builtin.video-compress',
        inputPath: sampleVideo,
        params: { codec: 'h264', quality: 'small', resolution: '720p', audioBitrate: '128k' }
      })
      assert.equal(compressJob.status, 'completed')
      assert.ok(compressJob.outputPath.endsWith('_compressed.mp4'))
      assert.ok(fs.statSync(compressJob.outputPath).size > 500)

      // 3a. 视频加字幕 — 软字幕无损封装 MKV
      const softSubJob = await service.run({
        pluginId: 'builtin.video-add-subtitle',
        inputPath: sampleVideo,
        params: { subtitleFile: sampleSrt, mode: 'soft', container: 'mkv', fontSize: 22 }
      })
      assert.equal(softSubJob.status, 'completed')
      assert.ok(softSubJob.outputPath.endsWith('.mkv'))
      assert.ok(fs.statSync(softSubJob.outputPath).size > 500)

      // 3b. 视频加字幕 — 硬字幕烧录（含中文+方括号路径）
      const hardSubJob = await service.run({
        pluginId: 'builtin.video-add-subtitle',
        inputPath: sampleVideo,
        params: { subtitleFile: sampleSrt, mode: 'hard', container: 'mp4', fontSize: 20 }
      })
      assert.equal(hardSubJob.status, 'completed')
      assert.ok(hardSubJob.outputPath.endsWith('.mp4'))
      assert.ok(fs.statSync(hardSubJob.outputPath).size > 500)

      // 4. 视频片段截取
      const trimJob = await service.run({
        pluginId: 'builtin.video-trim-clip',
        inputPath: sampleVideo,
        params: { startTime: '00:00:00', duration: '1', mode: 'fast' }
      })
      assert.equal(trimJob.status, 'completed')
      assert.ok(fs.statSync(trimJob.outputPath).size > 500)

      // 5. DIY 外置插件（视频转 GIF）
      const gifJob = await service.run({
        pluginId: 'diy.video-to-gif',
        inputPath: sampleVideo,
        params: { startTime: '00:00:00', duration: 1, fps: '8', width: '360' }
      })
      assert.equal(gifJob.status, 'completed')
      assert.ok(gifJob.outputPath.endsWith('.gif'))
      assert.ok(fs.statSync(gifJob.outputPath).size > 500)

      // 6. 撤回生成文件绝不伤原视频
      const undone = await service.undoOutput(gifJob.id)
      assert.equal(undone.removed, true)
      assert.equal(fs.existsSync(gifJob.outputPath), false)
      assert.deepEqual(fs.readFileSync(sampleVideo), originalBytes, 'original source video must stay untouched')
      assert.ok(events.some((e) => e.id === compressJob.id && e.status === 'completed' && e.progress === 100))

      // 7. R1 / R1-A 回归：外置插件拦截额外越界输出、非白名单滤镜（含 lut1d 位置参数读文件、引号/转义绕过）以及参数展开注入
      const victimFile = path.join(root, 'outside-victim.txt')
      fs.writeFileSync(victimFile, 'do-not-overwrite', 'utf8')
      assert.throws(
        () =>
          validateExternalManifest({
            id: 'diy.extra-output',
            name: '额外输出攻击',
            description: 'attempt extra output',
            runner: 'ffmpeg',
            input: { label: '视频', accept: ['.mp4'] },
            output: { template: '{stem}.mp4' },
            args: ['-i', '{input}', '{output}', victimFile]
          }),
        /唯一|输出|拦截/
      )
      for (const badFilter of [
        'movie=C:/secret.mp4',
        'lut1d=private.cube',
        '\\l\\u\\t\\1\\d=private.cube',
        "'lut1d'=private.cube",
        'scale=320:-2,lut1d=private.cube',
        'scale=320:-2;lut1d=private.cube',
        'lut1d@x=private.cube',
        'unknownfilter=1'
      ]) {
        assert.throws(
          () =>
            validateExternalManifest({
              id: 'diy.filter-read',
              name: '非白名单滤镜攻击',
              description: 'attempt blocked filter',
              runner: 'ffmpeg',
              input: { label: '视频', accept: ['.mp4'] },
              output: { template: '{stem}.mp4' },
              args: ['-i', '{input}', '-vf', badFilter, '{output}']
            }),
          /白名单|引号|转义|滤镜|拦截/,
          `filter must be rejected: ${badFilter}`
        )
      }
      // 合法复杂多分支纯变换滤镜图（如双遍 GIF 调色板）应正常放行
      const complexValid = validateExternalManifest({
        id: 'diy.palette-gif',
        name: '高质量调色板 GIF',
        description: 'complex pure transform filtergraph',
        runner: 'ffmpeg',
        input: { label: '视频', accept: ['.mp4'] },
        output: { template: '{stem}_hq.gif' },
        params: [{ key: 'w', label: '宽度', type: 'number', default: 360 }],
        args: [
          '-i',
          '{input}',
          '-filter_complex',
          '[0:v]fps=10,scale={param.w}:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse',
          '{output}'
        ]
      })
      assert.equal(complexValid.id, 'diy.palette-gif')

      let httpHits = 0
      const trapServer = http.createServer((_req, res) => {
        httpHits++
        res.writeHead(404)
        res.end()
      })
      await new Promise<void>((resolve) => trapServer.listen(0, '127.0.0.1', () => resolve()))
      try {
        const port = (trapServer.address() as any).port
        const evilUrl = `http://127.0.0.1:${port}/extra.mp4`
        assert.throws(
          () =>
            validateExternalManifest({
              id: 'diy.net-param',
              name: '网络参数注入',
              description: 'attempt net url via text param',
              runner: 'ffmpeg',
              input: { label: '视频', accept: ['.mp4'] },
              output: { template: '{stem}.mp4' },
              params: [{ key: 'extra', label: '地址', type: 'text', default: evilUrl }],
              args: ['-i', '{input}', '-i', '{param.extra}', '{output}']
            }),
          /文件选择参数|拦截/
        )
        // 合法白名单滤镜在运行期收到恶意拼接参数（试图通过逗号追加 lut1d 或 movie 滤镜），展开复核必须拦截且零网络请求
        const sneakyDir = path.join(vaultDir, 'plugins', 'diy-sneaky-filter')
        fs.mkdirSync(sneakyDir, { recursive: true })
        fs.writeFileSync(
          path.join(sneakyDir, 'plugin.json'),
          JSON.stringify({
            id: 'diy.sneaky-filter',
            name: '动态滤镜注入',
            description: 'test expanded filter check',
            runner: 'ffmpeg',
            input: { label: '视频', accept: ['.mp4'] },
            output: { template: '{stem}_sneaky.mp4' },
            params: [{ key: 'width', label: '宽度', type: 'text', default: '320' }],
            args: ['-i', '{input}', '-vf', 'scale={param.width}:-2', '{output}']
          }),
          'utf8'
        )
        await assert.rejects(
          () =>
            service.run({
              pluginId: 'diy.sneaky-filter',
              inputPath: sampleVideo,
              params: { width: '320:-2,lut1d=private.cube' }
            }),
          /白名单|滤镜|拦截/
        )
        await assert.rejects(
          () =>
            service.run({
              pluginId: 'diy.sneaky-filter',
              inputPath: sampleVideo,
              params: { width: `320:-2,movie=${evilUrl}` }
            }),
          /协议|白名单|滤镜|拦截/
        )
        assert.equal(httpHits, 0, 'blocked external plugin must never hit local HTTP server')
        assert.equal(fs.readFileSync(victimFile, 'utf8'), 'do-not-overwrite')
      } finally {
        await new Promise<void>((resolve) => trapServer.close(() => resolve()))
      }

      // 8. R2 回归：并发启动两个相同提取音频任务，原子落盘生成两个不同文件且绝不互覆
      const concurrentOutDir = path.join(root, 'concurrent-out')
      fs.mkdirSync(concurrentOutDir, { recursive: true })
      const [c1, c2] = await Promise.all([
        service.run({
          pluginId: 'builtin.video-extract-audio',
          inputPath: sampleVideo,
          outputDir: concurrentOutDir,
          params: { format: 'mp3', quality: '128k', aacCopy: false }
        }),
        service.run({
          pluginId: 'builtin.video-extract-audio',
          inputPath: sampleVideo,
          outputDir: concurrentOutDir,
          params: { format: 'mp3', quality: '128k', aacCopy: false }
        })
      ])
      assert.equal(c1.status, 'completed')
      assert.equal(c2.status, 'completed')
      assert.notEqual(c1.outputPath.toLowerCase(), c2.outputPath.toLowerCase(), 'concurrent jobs must publish to distinct output files')
      assert.ok(fs.existsSync(c1.outputPath) && fs.statSync(c1.outputPath).size > 500)
      assert.ok(fs.existsSync(c2.outputPath) && fs.statSync(c2.outputPath).size > 500)

      // 8b. R2 外部程序竞态回归：任务执行期间目标文件名被外部新建占位，落盘必须原子改名而不覆盖占位文件
      const raceOutDir = path.join(root, 'race-out')
      fs.mkdirSync(raceOutDir, { recursive: true })
      const startedRace = service.start({
        pluginId: 'builtin.video-extract-audio',
        inputPath: sampleVideo,
        outputDir: raceOutDir,
        params: { format: 'mp3', quality: '128k', aacCopy: false }
      })
      const competingPath = startedRace.job.outputPath
      fs.writeFileSync(competingPath, 'external competing file', 'utf8')
      const raceDone = await startedRace.done
      assert.equal(raceDone.status, 'completed')
      assert.notEqual(raceDone.outputPath.toLowerCase(), competingPath.toLowerCase(), 'atomic publish must bump filename on EEXIST')
      assert.equal(fs.readFileSync(competingPath, 'utf8'), 'external competing file', 'competing external file must remain intact')
      assert.ok(fs.existsSync(raceDone.outputPath) && fs.statSync(raceDone.outputPath).size > 500)

      // 9. R3 回归：生成文件被外部替换后，撤回旧任务必须拒绝并完好保留替换后的文件
      const trashedPaths: string[] = []
      const guardedService = new ToolPluginService({
        getDb: () => db,
        getVaultDir: () => vaultDir,
        getFfmpegConfig: () => ffmpeg,
        getProtectedRoots: () => [vaultDir],
        trashFile: async (p) => {
          trashedPaths.push(p)
          fs.rmSync(p, { force: true })
        }
      })
      const r3OutDir = path.join(root, 'r3-out')
      fs.mkdirSync(r3OutDir, { recursive: true })
      const r3Job = await guardedService.run({
        pluginId: 'builtin.video-extract-audio',
        inputPath: sampleVideo,
        outputDir: r3OutDir,
        params: { format: 'mp3', quality: '128k', aacCopy: false }
      })
      fs.writeFileSync(r3Job.outputPath, 'user replacement file', 'utf8')
      await assert.rejects(() => guardedService.undoOutput(r3Job.id), /已被修改或替换/)
      assert.equal(trashedPaths.length, 0, 'trashFile must not be called for replaced file')
      assert.equal(fs.readFileSync(r3Job.outputPath, 'utf8'), 'user replacement file')

      // 9b. R3-A 回归：对超过 128 KiB 的 WAV 文件原地改动中段单字节并恢复原 mtime/atime，全文件 SHA-256 必须检出并拒绝撤回
      const wavJob = await guardedService.run({
        pluginId: 'builtin.video-extract-audio',
        inputPath: sampleVideo,
        outputDir: r3OutDir,
        params: { format: 'wav', quality: '320k', aacCopy: false }
      })
      const wavStat = fs.statSync(wavJob.outputPath)
      assert.ok(wavStat.size > 160 * 1024, `expected WAV > 160 KiB, got ${wavStat.size}`)
      const midOffset = Math.floor(wavStat.size / 2)
      const editFd = fs.openSync(wavJob.outputPath, 'r+')
      let flippedByte = 0
      try {
        const one = Buffer.alloc(1)
        fs.readSync(editFd, one, 0, 1, midOffset)
        one[0] = one[0] ^ 0xff
        flippedByte = one[0]
        fs.writeSync(editFd, one, 0, 1, midOffset)
      } finally {
        fs.closeSync(editFd)
      }
      fs.utimesSync(wavJob.outputPath, wavStat.atime, wavStat.mtime)
      await assert.rejects(() => guardedService.undoOutput(wavJob.id), /已被修改或替换/)
      assert.equal(trashedPaths.length, 0, 'trashFile must not be called when mid-file byte changed even with preserved mtime')
      const verifyBuf = fs.readFileSync(wavJob.outputPath)
      assert.equal(verifyBuf[midOffset], flippedByte)

      // 10. R4 回归：插件导入与示例生成必须拒绝 Windows 目录联接写出插件目录之外
      if (process.platform === 'win32') {
        const outsideEscapeDir = path.join(root, 'outside-escape')
        fs.mkdirSync(outsideEscapeDir, { recursive: true })
        const junctionPluginDir = path.join(vaultDir, 'plugins', 'diy.junction')
        fs.symlinkSync(outsideEscapeDir, junctionPluginDir, 'junction')
        const jManifestSrc = path.join(root, 'junction-manifest.json')
        fs.writeFileSync(
          jManifestSrc,
          JSON.stringify({
            id: 'diy.junction',
            name: '联接逃逸测试',
            description: 'should be blocked',
            runner: 'ffmpeg',
            input: { label: '视频', accept: ['.mp4'] },
            output: { template: '{stem}.mp4' },
            args: ['-i', '{input}', '-c', 'copy', '{output}']
          }),
          'utf8'
        )
        assert.throws(() => importExternalPluginFromFile(db, vaultDir, jManifestSrc), /符号链接|目录联接/)
        assert.equal(fs.existsSync(path.join(outsideEscapeDir, 'plugin.json')), false)

        const sampleEscapeVault = path.join(root, 'sample-escape-vault')
        const samplePluginsRoot = path.join(sampleEscapeVault, 'plugins')
        fs.mkdirSync(samplePluginsRoot, { recursive: true })
        fs.symlinkSync(outsideEscapeDir, path.join(samplePluginsRoot, 'diy-video-to-gif'), 'junction')
        assert.throws(() => createSampleExternalPlugin(db, sampleEscapeVault), /符号链接|目录联接/)
        assert.equal(fs.existsSync(path.join(outsideEscapeDir, 'plugin.json')), false)
      }

      db.close()
    })
  }

  console.log(`Tool plugins verification: ${passed} passed, 0 failed`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
