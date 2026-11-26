// 假嗓子联调：不起 DSH、不起 Python、不出声，把「流式片段 → 切句 → 送嗓子」整条跑一遍。
//
// 做法：本地起一个 TCP 小服务假装是嗓子（daemon/tts-daemon.py），端口随机，
// 照收上来的行断言；插件那边用真的 apply()，事件形状照宿主的
// `agent/assistant-stream`（{ agent, frame }，frame.type 是 start/chunk/end）。
//
// 为什么不再连真的 47831：那条路要 Python、要音频设备，还得先起常驻进程，
// 换个环境就跑不了；而真正要验的是「切出来的东西对不对」，不是「喇叭响不响」。
import net from 'node:net'
import { apply } from './index.js'

let pass = 0
let fail = 0
const check = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want)
    if (ok) { pass++; console.log('  ✓ ' + name) }
    else { fail++; console.log('  ✗ ' + name + '\n    得到 ' + JSON.stringify(got) + '\n    期望 ' + JSON.stringify(want)) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 假嗓子：收一行文本就记下来（插件发完就关连接，所以按连接收）。 */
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

/** 造一个只有 on / systemPrompt / logger 的假 ctx。 */
function makeCtx(logs) {
    const handlers = {}
    const contexts = []
    return {
        ctx: {
            on: (name, fn) => { handlers[name] = fn },
            systemPrompt: { context: (c) => { contexts.push(c) } },
            logger: { info: (m) => { logs.push(String(m)) } },
        },
        contexts,
        fire: (...args) => {
            const fn = handlers['agent/assistant-stream']
            if (!fn) throw new Error('插件没挂 agent/assistant-stream（speakBody 关了？）')
            fn(...args)
        },
    }
}

const fake = await startFakeDaemon()
const logs = []
const { ctx, contexts, fire } = makeCtx(logs)
apply(ctx, { enabled: true, port: fake.port, speechPrompt: true })

const send = (frame, agent) => fire({}, { agent: agent || {}, frame })
const sid = 'session-test'
const aid = sid + ':1'
const waitHeard = async (n) => {
    for (let i = 0; i < 50 && fake.heard.length < n; i++) await sleep(20)
    return fake.heard.slice()
}

console.log('=== 1. 系统提示注入 ===')
const prompt = (contexts[0] && contexts[0].text()) || ''
check('注入了语音模式那一段', prompt.includes('语音模式'), true)
check('里面没有 [[say]] 这种标记约定', prompt.includes('[[say]]'), false)

console.log('=== 2. 正文按句送嗓子（不等整段）===')
send({ type: 'start', attemptId: aid, revision: 1, turn: 1, step: 1 })
for (const p of ['这是第一句。', '这是第二句，', '还有后半句。']) {
    send({ type: 'chunk', attemptId: aid, revision: 2, chunk: { type: 'text-delta', text: p } })
}
send({ type: 'end', attemptId: aid, revision: 9 })
check('两句都送到了', await waitHeard(2), ['这是第一句。', '这是第二句，还有后半句。'])

console.log('=== 3. 思考过程不念 ===')
fake.heard.length = 0
send({ type: 'start', attemptId: aid + 'b', turn: 1, step: 2 })
send({ type: 'chunk', attemptId: aid + 'b', chunk: { type: 'reasoning-delta', text: '这是思考过程，不该被念。' } })
send({ type: 'end', attemptId: aid + 'b' })
await sleep(80)
check('一个字都没送', fake.heard.slice(), [])

console.log('=== 4. 代码块整块跳过 ===')
fake.heard.length = 0
send({ type: 'start', attemptId: aid + 'c', turn: 1, step: 3 })
for (const p of ['看看这个。', '```js\nconst a = 1\n```', '改好了。']) {
    send({ type: 'chunk', attemptId: aid + 'c', chunk: { type: 'text-delta', text: p } })
}
send({ type: 'end', attemptId: aid + 'c' })
check('只念围栏外的', await waitHeard(2), ['看看这个。', '改好了。'])

console.log('=== 5. 一轮有上限：念够就不念了 ===')
fake.heard.length = 0
send({ type: 'start', attemptId: aid + 'd', turn: 2, step: 1 })
for (let i = 0; i < 10; i++) {
    send({ type: 'chunk', attemptId: aid + 'd', chunk: { type: 'text-delta', text: '第' + i + '句。' } })
}
send({ type: 'end', attemptId: aid + 'd' })
const capped = await waitHeard(6)
check('最多 6 句（maxSentencesPerTurn）', capped.length, 6)
check('日志里说了为什么停', logs.some((l) => l.includes('念够上限')), true)

console.log('=== 6. 两路会话交错不串台 ===')
fake.heard.length = 0
send({ type: 'start', attemptId: 'sess-A:1', turn: 1, step: 1 })
send({ type: 'start', attemptId: 'sess-B:1', turn: 1, step: 1 })
send({ type: 'chunk', attemptId: 'sess-A:1', chunk: { type: 'text-delta', text: '甲说前半句，' } })
send({ type: 'chunk', attemptId: 'sess-B:1', chunk: { type: 'text-delta', text: '乙完全不相干。' } })
send({ type: 'chunk', attemptId: 'sess-A:1', chunk: { type: 'text-delta', text: '后半句结束。' } })
send({ type: 'end', attemptId: 'sess-A:1' })
send({ type: 'end', attemptId: 'sess-B:1' })
check('各归各的', (await waitHeard(2)).sort(), ['乙完全不相干。', '甲说前半句，后半句结束。'].sort())

console.log('=== 7. 嗓子没起来：静默丢，不抛异常 ===')
const dead = await new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
        const port = s.address().port
        s.close(() => resolve(port))     // 关掉，这个端口上没人接
    })
})
const logs2 = []
const ctx2 = makeCtx(logs2)
apply(ctx2.ctx, { enabled: true, port: dead, speechPrompt: false })
let threw = null
try {
    ctx2.fire({}, { agent: {}, frame: { type: 'start', attemptId: 's:1', turn: 1 } })
    ctx2.fire({}, { agent: {}, frame: { type: 'chunk', attemptId: 's:1', chunk: { type: 'text-delta', text: '这句没人接。' } } })
    ctx2.fire({}, { agent: {}, frame: { type: 'end', attemptId: 's:1' } })
    await sleep(200)
} catch (e) {
    threw = e
}
check('没抛异常', threw, null)
check('只记一次日志', logs2.filter((l) => l.includes('嗓子没起来')).length, 1)

fake.srv.close()
console.log(`\n${fail === 0 ? '全过' : '有失败'}：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
