// dsh-voice-live 的假嗓子联调：不起 DSH、不起 Python、不出声。
//
// 验的是三条约定：
//   1. 没标记也念（requireMarker 默认 false）—— 单独装这个包也能听见声
//   2. 有 [[say]] 就只念标记里那段，不再念正文
//   3. requireMarker true 时没标记一个字都不念
// 外加 targetFile 的两态（有文件 = 只念那一条；没文件 = 不限会话）。
import net from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from './index.js'

let pass = 0
let fail = 0
const check = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want)
    if (ok) { pass++; console.log('  ✓ ' + name) }
    else { fail++; console.log('  ✗ ' + name + '\n    得到 ' + JSON.stringify(got) + '\n    期望 ' + JSON.stringify(want)) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function startFakeDaemon() {
    const heard = []
    const srv = net.createServer((sock) => {
        let buf = ''
        sock.setEncoding('utf8')
        sock.on('data', (d) => { buf += d })
        sock.on('end', () => { if (buf.trim()) heard.push(buf.trim()) })
        sock.on('error', () => {})
    })
    return new Promise((resolve) => {
        srv.listen(0, '127.0.0.1', () => resolve({ srv, heard, port: srv.address().port }))
    })
}

const fake = await startFakeDaemon()
const tmp = mkdtempSync(join(tmpdir(), 'dsh-voice-live-test-'))
const stateFile = join(tmp, 'spoken.json')
const targetFile = join(tmp, 'target.json')

/** 造一个假 ctx + 一套订阅。 */
function mount(config) {
    const handlers = {}
    const logs = []
    const spoken = []
    const ctx = {
        on: (name, fn) => { handlers[name] = fn },
        logger: { info: (m) => { logs.push(String(m)) } },
    }
    apply(ctx, { port: fake.port, stateFile, targetFile, ...config })
    const fire = (frame) => handlers['agent/assistant-stream']({}, { agent: {}, frame })
    return { fire, logs, spoken, ctx }
}

const waitHeard = async (n) => {
    for (let i = 0; i < 60 && fake.heard.length < n; i++) await sleep(20)
    return fake.heard.slice()
}
const delta = (attemptId, text) => ({ type: 'chunk', attemptId, chunk: { type: 'text-delta', text } })

console.log('=== 1. 没有标记也念正文（requireMarker 默认 false）===')
const m1 = mount({})
m1.fire({ type: 'start', attemptId: 'sess-1:1', turn: 1 })
m1.fire(delta('sess-1:1', '这是第一句。'))
m1.fire(delta('sess-1:1', '这是第二句。'))
m1.fire({ type: 'end', attemptId: 'sess-1:1' })
check('两句都念了', await waitHeard(2), ['这是第一句。', '这是第二句。'])

console.log('=== 2. 开头就是 [[say]] 时，只念标记里那段 ===')
fake.heard.length = 0
const m2 = mount({})
m2.fire({ type: 'start', attemptId: 'sess-2:1', turn: 1 })
m2.fire(delta('sess-2:1', '[[say]]嘴上说的这一版，短一点。'))
m2.fire(delta('sess-2:1', '[[/say]]'))
m2.fire(delta('sess-2:1', '\n\n正文这一段是给眼睛看的，里面有路径和表格。'))
m2.fire({ type: 'end', attemptId: 'sess-2:1' })
check('只念标记里的', await waitHeard(1), ['嘴上说的这一版，短一点。'])

console.log('=== 2b. [[say]] 不在开头：按正文念（开头的规则是故意的）===')
fake.heard.length = 0
const m2b = mount({})
m2b.fire({ type: 'start', attemptId: 'sess-2b:1', turn: 1 })
m2b.fire(delta('sess-2b:1', '先说一句话。'))
m2b.fire(delta('sess-2b:1', '[[say]]这句来得太晚。[[/say]]'))
m2b.fire({ type: 'end', attemptId: 'sess-2b:1' })
// 正文是边生成边念的，等走到一半才发现有标记，前面那句早就出声了；
// 所以改念哪一路只看开头——这条不是 bug，是刻意的，写在这里免得以后被"修"掉。
// 结果：标记本身被剥掉，标记里那段的字当成正文念。
check('标记被剥掉、字照念（不再单独成一段）', await waitHeard(2), ['先说一句话。', '这句来得太晚。'])

console.log('=== 3. requireMarker true：没标记一个字都不念 ===')
fake.heard.length = 0
const m3 = mount({ requireMarker: true })
m3.fire({ type: 'start', attemptId: 'sess-3:1', turn: 1 })
m3.fire(delta('sess-3:1', '这段没有标记，不该被念。'))
m3.fire({ type: 'end', attemptId: 'sess-3:1' })
await sleep(120)
check('没念', fake.heard.slice(), [])

console.log('=== 4. 有 targetFile 就只念那一条会话 ===')
fake.heard.length = 0
writeFileSync(targetFile, JSON.stringify({ sessionId: 'sess-A' }))
const m4 = mount({})
m4.fire({ type: 'start', attemptId: 'sess-A:1', turn: 1 })
m4.fire(delta('sess-A:1', '这条是当前会话。'))
m4.fire(delta('sess-B:1', '这条是别的会话。'))
m4.fire({ type: 'end', attemptId: 'sess-B:1' })
m4.fire({ type: 'end', attemptId: 'sess-A:1' })
check('只念当前会话那句', await waitHeard(1), ['这条是当前会话。'])
check('已念标记里有 sessionId', JSON.parse(readFileSync(stateFile, 'utf8')).sessionId, 'sess-A')

console.log('=== 5. 没有 targetFile 就不限会话 ===')
fake.heard.length = 0
rmSync(targetFile, { force: true })
const m5 = mount({})
m5.fire({ type: 'start', attemptId: 'sess-X:1', turn: 1 })
m5.fire({ type: 'start', attemptId: 'sess-Y:1', turn: 1 })
m5.fire(delta('sess-X:1', '甲这句。'))
m5.fire(delta('sess-Y:1', '乙这句。'))
m5.fire({ type: 'end', attemptId: 'sess-X:1' })
m5.fire({ type: 'end', attemptId: 'sess-Y:1' })
check('两路都念了', (await waitHeard(2)).sort(), ['乙这句。', '甲这句。'].sort())

fake.srv.close()
rmSync(tmp, { recursive: true, force: true })
console.log(`\n${fail === 0 ? '全过' : '有失败'}：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
