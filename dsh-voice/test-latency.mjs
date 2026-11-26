// 首句延迟实测：喂一串带时间戳的 text-delta，量「第一段文字到达 → 嗓子出第一个音」到底多少毫秒。
//
// 为什么要这份：README 里但凡写一个延迟数字，就得是这台机器上量出来的，不能是拍脑袋的。
// 这里量的是**发布默认配置**（dsh-voice 默认参数 + daemon 默认后端），不是某个调过的参数组合。
//
// 量三段，最后一段才是人真正感觉到的那个数：
//   1) 第一段文字到达 → daemon 收到第一句   （切句器等这句写完 + 发出去）
//   2) daemon 收到 → 第一个音频字节        （合成 + 播放器起）
//   3) 第一段文字到达 → 第一个音频字节      （1 + 2）
//
// 跑法（不需要 DSH 宿主，只需要 Python + 能出声或能合成）：
//   node test-latency.mjs           # 默认
//   node test-latency.mjs --runs 5  # 多量几次，看波动
//   PYTHON=/path/to/python node test-latency.mjs --backend edge
//
// 注意：它会真的合成（默认 SAPI 后端真实出声）。要静音就先设 PAO_TTS_SILENT=1，
// 静音时「第一个音频字节」的时刻照记——那一步本来就是合成器的活儿，跟播不播无关。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from './index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const DAEMON = join(HERE, '..', 'daemon', 'tts-daemon.py')
const PYTHON = process.env.PYTHON || process.env.PY || 'python'

const argv = process.argv.slice(2)
const argOf = (name, dflt) => {
    const i = argv.indexOf('--' + name)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
}
const RUNS = Math.max(1, Number(argOf('runs', 3)) || 3)
const BACKEND = argOf('backend', '')            // 留空 = daemon 自己的默认后端
const SILENT = process.env.PAO_TTS_SILENT === '1'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 这一串就是模拟模型边说边吐的字，按真实语速一字一字给（每块约 40ms）。 */
const PIECES = [
    '你现在听到的这句，',            // 第一句到这儿就齐了
    '是我写到一半就念出来的。',
    '后面那几句还在路上，',
    '不用等整段写完。',
]
const GAP_MS = 40

function freePort() {
    return new Promise((resolve) => {
        const s = net.createServer()
        s.listen(0, '127.0.0.1', () => {
            const p = s.address().port
            s.close(() => resolve(p))
        })
    })
}

function ping(port, timeoutMs = 1500) {
    return new Promise((resolve) => {
        const sock = net.createConnection({ host: '127.0.0.1', port })
        let got = ''
        const done = (ok) => {
            try { sock.destroy() } catch {}
            resolve(ok)
        }
        sock.setTimeout(timeoutMs)
        // 必须 end()（半关）：嗓子那头是「收到连接关闭」才当成一句话说完的，
        // 只 write 不 end，它会一直等到超时才回话。
        sock.on('connect', () => sock.end('/ping'))
        sock.on('data', (d) => { got += d })
        sock.on('close', () => done(got.includes('pong')))
        sock.on('timeout', () => done(false))
        sock.on('error', () => done(false))
    })
}

/** 起一个 daemon，收它 stdout 里的机器可读行：ms=<epoch>。 */
async function startDaemon() {
    const port = await freePort()
    const args = [DAEMON, '--port', String(port)]
    if (BACKEND) args.push('--backend', BACKEND)
    if (SILENT) args.push('--silent')
    const child = spawn(PYTHON, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const state = { recv: [], first: [], play: [], done: [], log: [], port, child, dead: false }
    const eat = (buf) => {
        for (const line of buf.toString('utf8').split(/\r?\n/)) {
            if (!line) continue
            state.log.push(line)
            const ms = line.match(/\bms=(\d+)/)
            if (line.startsWith('[req]') && ms) state.recv.push(Number(ms[1]))
            else if (line.startsWith('[first]') && ms) state.first.push(Number(ms[1]))
            else if (line.startsWith('[play]') && ms) state.play.push(Number(ms[1]))
            else if (line.startsWith('[done]') && ms) state.done.push(Number(ms[1]))
        }
    }
    child.stdout.on('data', eat)
    child.stderr.on('data', (b) => { state.log.push('[stderr] ' + b.toString('utf8').trim()) })
    child.on('exit', (code) => {
        state.dead = true
        state.exitCode = code
    })

    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
        if (state.dead) break
        if (await ping(port)) return state
        await sleep(120)
    }
    child.kill()
    return state
}

function makeCtx() {
    const handlers = {}
    return {
        ctx: {
            on: (name, fn) => { handlers[name] = fn },
            systemPrompt: { context: () => {} },
            logger: { info: () => {} },
        },
        fire: (...a) => handlers['agent/assistant-stream'](...a),
    }
}

const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b)
    return s[Math.floor(s.length / 2)]
}

if (!existsSync(DAEMON)) {
    console.error('找不到 ' + DAEMON + '（daemon/ 应该跟两个包放一起）')
    process.exit(2)
}

console.log(`=== 首句延迟实测（后端 ${BACKEND || 'daemon 默认'}，${SILENT ? '静音' : '出声'}）===`)
const rows = []
for (let run = 1; run <= RUNS; run++) {
    const d = await startDaemon()
    if (d.dead) {
        console.error('daemon 没起来。它的输出：')
        for (const l of d.log) console.error('  ' + l)
        console.error('\n这台上没有可用的语音后端？装一个再跑：')
        console.error('  pip install edge-tts  &&  node test-latency.mjs --backend edge')
        process.exit(2)
    }

    const { ctx, fire } = makeCtx()
    const port = d.port
    // 发布默认配置：这里一个参数都不传，跑的就是 README 里那张表的默认值。
    apply(ctx, { port })

    const aid = 'latency-test:' + run
    d.recv.length = 0
    d.first.length = 0

    const t0 = Date.now()               // 第一段文字"到达"
    fire({}, { agent: {}, frame: { type: 'start', attemptId: aid, turn: run, step: 1 } })
    for (const p of PIECES) {
        fire({}, { agent: {}, frame: { type: 'chunk', attemptId: aid, chunk: { type: 'text-delta', text: p } } })
        await sleep(GAP_MS)
    }
    const tEndFeed = Date.now()

    // 等 daemon 报出第一个音频块
    const deadline = Date.now() + 30000
    while (Date.now() < deadline && d.first.length === 0) await sleep(10)

    fire({}, { agent: {}, frame: { type: 'end', attemptId: aid } })
    await sleep(300)
    d.child.kill()

    if (!d.recv.length || !d.first.length) {
        console.error(`第 ${run} 次没量到：recv=${d.recv.length} first=${d.first.length}`)
        for (const l of d.log) console.error('  ' + l)
        process.exit(1)
    }

    const recv = d.recv[0]
    const first = d.first[0]
    const play = d.play.length ? d.play[0] : null
    rows.push({
        send_ms: recv - t0,             // 文字到齐 → daemon 收到
        synth_ms: first - recv,         // daemon 收到 → 第一个音（合成出来）
        total_ms: first - t0,           // 文字到 → 合成出第一个音
        play_ms: play ? play - t0 : null, // 文字到 → 播放器起来（真能听见）
        feed_ms: tEndFeed - t0,         // 整串文字喂完用了多久（对照：等整段的话得等到这儿）
    })
    console.log(`  第 ${run} 次：送出去 ${recv - t0}ms / 合成 ${first - recv}ms / 合计 ${first - t0}ms`
        + (play ? ` / 播放器起 ${play - t0}ms` : ''))
}

console.log('\n=== 结果（毫秒）===')
console.log('  第一段文字到达 → daemon 收到第一句：' + rows.map((r) => r.send_ms).join(' / ')
    + `，中位 ${median(rows.map((r) => r.send_ms))}`)
console.log('  daemon 收到 → 第一个音频字节：      ' + rows.map((r) => r.synth_ms).join(' / ')
    + `，中位 ${median(rows.map((r) => r.synth_ms))}`)
console.log('  ── 第一段文字到达 → 合成出第一个音：' + rows.map((r) => r.total_ms).join(' / ')
    + `，中位 ${median(rows.map((r) => r.total_ms))}`)
const played = rows.filter((r) => r.play_ms !== null)
if (played.length) {
    console.log('  ── 第一段文字到达 → 播放器起来：    ' + played.map((r) => r.play_ms).join(' / ')
        + `，中位 ${median(played.map((r) => r.play_ms))}`)
} else {
    console.log('  （静音跑的：没有播放器，所以量不到「喇叭出声」那一刻；去掉 PAO_TTS_SILENT=1 再跑一次）')
}
console.log('  对照：整串文字全部喂完要 ' + median(rows.map((r) => r.feed_ms))
    + 'ms（等整段再合成的话，至少等到这儿）')

const worst = Math.max(...rows.map((r) => r.total_ms))
if (RUNS >= 3 && worst > median(rows.map((r) => r.total_ms)) * 3) {
    console.log('\n⚠ 波动很大（最慢是最快的好几倍）：多半是第一次跑要起 powershell / 连网，前面几次预热后更稳。')
}
console.log('\n把上面「第一段文字到达 → 第一个音」的中位数抄进 README；量不出来就别写数字。')
