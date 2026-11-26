/**
 * voice-live —— 语音对话的宿主侧：订阅生成流，边写边念
 *
 * 它干的事只有一件：**不等整轮写完就开始念**。实测整轮等下来是 7~71 秒的静音。
 *
 * 两种念法，靠 requireMarker 切换：
 *
 * - `requireMarker: false`（默认）：**念正文**。文本一到就按句切、切出一句送一句，
 *   跟 dsh-voice 里那个切句器同一套规则（这里是它的小号副本——两个包各自独立，
 *   谁都不用去 import 另一个；规则要一起改，别只改一边）。
 *   文本里要是出现 `[[say]]`，就切到下面那条路。
 *
 * - `requireMarker: true`：只在 `[[say]]...[[/say]]` 里念。
 *   适合「正文给眼睛看、嘴上另说一版」的用法：正文可以带表格、路径、代码，
 *   嘴上那版单独写一遍口语。
 *
 * 边界（都是踩过的）：
 * - 只对「当前这条会话」生效——有 targetFile 就按它过滤，没有就不限会话。
 *   认不出来源时宁可不念，也别念到别的会话里去。
 * - 每个 attempt 只念一次：多步任务里模型会分多次写，不锁的话同一段会被念两遍。
 * - 单次口粮：最多 maxSentences 句 / maxChars 字，超了剩下的不念。
 * - 嗓子没起来就静默跳过并记一次日志，不拖慢生成。
 */

import net from 'node:net'

const ENDERS = new Set(['。', '！', '？', '；', '!', '?', ';', '…', '\n'])
const SOFT = new Set(['，', ',', '、', '：', ':'])
const OPEN = '[[say]]'
const CLOSE = '[[/say]]'

/** 把一段话按句切，最多取 maxSentences 句 / maxChars 字 */
export function clampForSpeech(text, { maxChars = 300, maxSentences = 20 } = {}) {
    const t = String(text || '').replace(/\s+/g, ' ').trim()
    if (!t) return ''
    const parts = []
    let cur = ''
    for (const ch of t) {
        cur += ch
        if (ENDERS.has(ch)) {
            parts.push(cur)
            cur = ''
        }
        if (parts.length >= maxSentences) break
    }
    if (cur && parts.length < maxSentences) parts.push(cur)
    let out = ''
    for (const p of parts) {
        if ((out + p).length > maxChars) break
        out += p
    }
    return out.trim()
}

/** 直接写常驻嗓子（127.0.0.1:47831），不经子进程、不等回执的语义 */
export function sayViaDaemon(text, { port = 47831, timeoutMs = 5000 } = {}) {
    return new Promise((resolve) => {
        const sock = net.createConnection({ host: '127.0.0.1', port })
        let done = false
        const finish = (ok, why) => {
            if (done) return
            done = true
            try { sock.destroy() } catch {}
            resolve({ ok, why })
        }
        sock.setTimeout(timeoutMs)
        sock.on('connect', () => sock.end(String(text)))
        sock.on('close', () => finish(true, ''))
        sock.on('timeout', () => finish(false, 'timeout'))
        sock.on('error', (e) => finish(false, String(e && e.message ? e.message : e)))
    })
}

/** 正文模式用的切句器：跟 dsh-voice 那个同一套规则的小号版本。 */
function makeSplitter({ maxSentenceChars = 38, minChars = 3 } = {}) {
    let buf = ''
    let inFence = false
    const emit = (text, out) => {
        const t = String(text || '')
            .replace(/^[\s>*#-]+/, '')
            .replace(/\s+/g, ' ')
            .trim()
        if (t.length >= minChars) out(t)
    }
    return {
        push(text, out) {
            for (const ch of text) {
                if (ch === '`') {
                    buf += ch
                    if (buf.endsWith('```')) {
                        inFence = !inFence
                        buf = ''
                    }
                    continue
                }
                if (inFence) continue
                if (ch === '\n') {
                    const t = buf
                    buf = ''
                    emit(t, out)
                    continue
                }
                buf += ch
                if (ENDERS.has(ch)) {
                    const t = buf
                    buf = ''
                    emit(t, out)
                } else if (buf.length >= maxSentenceChars) {
                    let cut = -1
                    for (let i = buf.length - 1; i >= 0; i--) {
                        if (SOFT.has(buf[i])) { cut = i; break }
                    }
                    if (cut > 0) {
                        const head = buf.slice(0, cut + 1)
                        buf = buf.slice(cut + 1)
                        emit(head, out)
                    }
                }
            }
        },
        flush(out) {
            const t = buf
            buf = ''
            emit(t, out)
        },
    }
}

/**
 * 挂上订阅。返回 disposer。
 *
 * @param {object} ctx 宿主上下文（只用到 ctx.on）
 * @param {object} o
 * @param {() => (string|null)} [o.getTarget] 当前该念给谁听的 sessionId；返回 null = 不限会话
 * @param {number} [o.port] 嗓子端口
 * @param {number} [o.maxChars] 单次最多念多少字
 * @param {number} [o.maxSentences] 单次最多念几句
 * @param {boolean} [o.requireMarker] 只念 [[say]] 里的内容
 * @param {(m: string) => void} [o.log]
 * @param {(info: object) => void} [o.onSpoken] 念出去之后的通知（给壳写「已念」标记）
 * @param {(info: object) => void} [o.onRoundStart] 新一轮开始的通知
 */
export function attachVoiceLive(ctx, o = {}) {
    const getTarget = typeof o.getTarget === 'function' ? o.getTarget : () => null
    const port = Number(o.port) || 47831
    const maxChars = Number(o.maxChars) || 300
    const maxSentences = Number(o.maxSentences) || 20
    const requireMarker = Boolean(o.requireMarker)
    const log = typeof o.log === 'function' ? o.log : () => {}

    /** attemptId -> { text, mode, done, sentences, chars, splitter } */
    const bufs = new Map()

    const speak = (attempt, text, full) => {
        const t0 = Date.now()
        void sayViaDaemon(text, { port }).then((r) => {
            if (r.ok) {
                log(`voice-live: 边写边念 ${text.length} 字 → ${Date.now() - t0}ms`)
                if (typeof o.onSpoken === 'function') {
                    try { o.onSpoken({ at: Date.now(), attempt, text, full }) } catch {}
                }
            } else {
                log('voice-live: 嗓子没应（' + r.why + '），这一句跳过')
            }
        })
    }

    /** 正文模式：切出一句送一句，受单次口粮限制 */
    const feedBody = (st, attempt, out) => {
        if (st.chars >= maxChars || st.sentences >= maxSentences) return
        const say = clampForSpeech(out, {
            maxChars: maxChars - st.chars,
            maxSentences: maxSentences - st.sentences,
        })
        if (!say) return
        st.sentences += 1
        st.chars += say.length
        speak(attempt, say, say)
    }

    const onFrame = (...args) => {
        try {
            const payload = args.find((a) => a && typeof a === 'object' && a.frame)
            if (!payload) return
            const frame = payload.frame
            const attempt = String(frame.attemptId || '')
            const sessionId = attempt.includes(':') ? attempt.slice(0, attempt.lastIndexOf(':')) : ''
            // 有 targetFile 就按它过滤；没有（getTarget 返回空）就不限会话。
            // 但来源必须认得出来——认不出就别念，念到别的会话上比不念难查得多。
            if (!sessionId) return
            const target = getTarget()
            if (target && sessionId !== target) return

            // 新一轮开始：把这一轮的状态清掉，同时告诉外面「上一轮的已念印作废」——
            // 印必须绑在轮上，不能靠时间窗近似（同一会话连两轮时，前一轮的印会把
            // 后一轮的「整轮结束再念一遍」也一起挡掉，那一轮就整段没声）。
            if (frame.type === 'start') {
                bufs.delete(attempt)
                if (typeof o.onRoundStart === 'function') {
                    try {
                        o.onRoundStart({
                            attempt, sessionId,
                            turn: frame.turn, step: frame.step, at: Date.now(),
                        })
                    } catch { /* 清印失败不该拖住念稿 */ }
                }
                return
            }
            if (frame.type === 'end') {
                const st = bufs.get(attempt)
                // 正文模式下最后可能还剩半句没等到标点；到这里补一刀念掉。
                if (st && st.mode === 'body' && !st.done) st.splitter.flush((s) => feedBody(st, attempt, s))
                bufs.delete(attempt)
                return
            }
            const chunk = frame.chunk
            if (!chunk || chunk.type !== 'text-delta' || typeof chunk.text !== 'string') return

            let st = bufs.get(attempt)
            if (!st) {
                st = {
                    text: '', mode: requireMarker ? 'marker' : 'unknown', done: false,
                    sentences: 0, chars: 0, fed: 0,
                    splitter: makeSplitter({
                        maxSentenceChars: Number(o.maxSentenceChars) || 38,
                        minChars: Number(o.minChars) || 3,
                    }),
                }
                bufs.set(attempt, st)
            }
            if (st.done) return
            st.text += chunk.text

            if (st.mode === 'unknown') {
                // 只在**开头**判断这一轮走哪条路：`[[say]]` 写在最前面就是标记模式，
                // 否则念正文。为什么不"全文搜 [[say]]"——正文是边生成边念的，
                // 等搜到后半段才发现有标记，前面那些早念出去了，等于两边都念了一遍。
                // 还在 `[[say]]` 的前缀阶段（比如刚来一个 `[`）就先不判，等下一块。
                const head = st.text.replace(/^\s+/, '')
                if (head.startsWith(OPEN)) st.mode = 'marker'
                else if (OPEN.startsWith(head) || head === '') return
                else st.mode = 'body'
            }

            if (st.mode === 'body') {
                // 末尾可能是「[[」的前半个字符，先留到下一块再判，别把半个括号念出来
                let end = st.text.length
                const half = st.text.match(/\[\[?$/)
                if (half) end = half.index
                if (end > st.fed) {
                    const seg = st.text.slice(st.fed, end).replace(/\[\[\/?say\]\]/g, '')
                    st.fed = end
                    st.splitter.push(seg, (s) => feedBody(st, attempt, s))
                }
                return
            }

            {
                const m = st.text.match(/\[\[say\]\]([\s\S]*?)\[\[\/say\]\]/)
                if (!m) return
                st.done = true
                const say = clampForSpeech(m[1], { maxChars, maxSentences })
                if (!say) {
                    log('voice-live: [[say]] 是空的，跳过')
                    return
                }
                // full 是 [[say]] 里的原文（只折叠空白、不截断）：壳拿它跟自己从回复里
                // 抠出来的那段比，两边都是全文才可能对上。只给截断过的 text，
                // 长句一被截就永远对不上，壳会以为没念过、整轮再念一遍。
                speak(attempt, say, String(m[1] || '').replace(/\s+/g, ' ').trim())
            }
        } catch (e) {
            log('voice-live: 处理流式帧出错 ' + String(e))
        }
    }

    // 有的宿主把 payload 直接给、有的给散参，两种都收
    const off = ctx.on('agent/assistant-stream', onFrame)
    return () => {
        bufs.clear()
        try {
            if (typeof off === 'function') off()
        } catch {}
    }
}
