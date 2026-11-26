// 打包前把仓库根上的 daemon/ 拷进包里。
//
// 为什么这么做：嗓子（daemon/tts-daemon.py + sapi-worker.ps1）在仓库根上只有一份，
// 它是插件跑起来的前提——npm 包不带它，装包的人就是「装上但不响」。
// 复制而不是各存一份，是为了让源码永远只有一个出处（改一个地方，两个地方都对）。
// 拷过去的这份被 .gitignore 挡着，不会进版本库。
import { cpSync, existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, '..')
const src = join(pkgRoot, '..', 'daemon')
const dst = join(pkgRoot, 'daemon')

if (!existsSync(src)) {
    console.error('[copy-daemon] 找不到 ' + src + '（打包要在仓库里跑：daemon/ 跟两个包是同级目录）')
    process.exit(1)
}
rmSync(dst, { recursive: true, force: true })
cpSync(src, dst, { recursive: true })
console.log('[copy-daemon] ' + src + ' → ' + dst)
