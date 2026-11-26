/**
 * dsh-voice —— 语音对话模式：边生成边念，顺手把回复的口气拽回口语
 *
 * 两个目的，一个在管线，一个在口气：
 *
 * 1) **更快出声**。以前要等整轮回复写完、再整段合成，中间全是静音。
 *    现在挂在宿主的 `agent/assistant-stream` 上：模型每吐一段 `text-delta`，
 *    这里就攒着，凑够一句立刻丢给常驻嗓子（daemon/tts-daemon.py，监听 127.0.0.1:47831）
 *    去合成并边收边播。后面的句子跟模型生成同时进行，不用等整段。
 *    具体的首句延迟不写在注释里——去跑 `node test-latency.mjs`，那个数是量出来的。
 *
 * 2) **更像人在聊天**。往系统提示里压一段「你现在是被听见的，不是被读的」，
 *    让它少写 markdown、少堆行话、句子短下来。这条是提示注入，不是硬改输出——
 *    它仍然可能写出书面语，但概率会低很多。
 *
 * 边界（写在这里免得以后自己忘）：
 * - 只念 `text-delta`（正文），思考过程的 `reasoning-delta` 一律不念。
 * - ``` 代码块整块跳过：读出来是噪音，而且会让切句错位。
 * - 切句按标点；一句超过 maxSentenceChars 就在最近的逗号处先断，避免一口气念一长串。
 * - **一轮有上限**：念够 maxCharsPerTurn 字或 maxSentencesPerTurn 句就闭嘴，
 *   剩下的只显示不念。没有这个闸，一份长报告会被整篇念出来——那正是要解决的问题。
 * - 嗓子没起来时静默丢句子，只记一次日志——不能因为念不出来拖慢整轮。
 */

import net from 'node:net'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-voice'

// systemPrompt 是唯一硬依赖：拿不到它，口气那一半就没意义。
export const inject = ['systemPrompt']

const DEFAULTS = {
    enabled: true,
    port: 47831,
    maxSentenceChars: 38,   // 超过这么长就在逗号处先断一句
    minChars: 3,            // 再短就不念了：留「好的」这类，挡掉单个「嗯」
    speechPrompt: true,     // 是否往系统提示里加「说人话」那段
    onlySessions: [],       // 空数组 = 所有会话都念；填了 sessionId 就只念这些
    // 只念「当前正在对话的那一条」：打开后读 targetFile 里那条会话，别的会话一个字都不念。
    // 默认关——多数人只有一条会话，开着反而要你先去写一个状态文件才能听见声。
    // 有前端壳（悬浮窗、桌面前端那类）的人把它打开，让壳写 {"sessionId": "..."} 进那个文件。
    onlyTarget: false,
    targetFile: '',         // 留空 = ~/.dsh/dsh-voice/target.json
    // 念不念「正文」。
    // false + 另一个包 dsh-voice-live = 「正文给眼睛看、嘴上另说一版」，用 [[say]] 把嘴上那版标出来。
    // 默认 true：只装这一个包的人，不念正文等于什么也听不见。
    // 两个包一起装时把它改成 false，否则同一句话会被念两遍。
    speakBody: true,
    skipCode: true,
    dryRun: false,          // true = 只往日志写「要念什么」，不发嗓子
    // 一轮最多念多少字 / 几句。占位句（「我去查查」）也会吃掉额度，
    // 所以给得宽一点：占位 + 结论都说得下，长篇报告还是会被截住。
    maxCharsPerTurn: 120,
    maxSentencesPerTurn: 6,
    // 静默超过这么久算新的一段：中间在跑工具，口粮重开一份。
    // 整轮总量还有硬顶 totalCharsCap，防着一路重开把报告整篇念完。
    stepGapMs: 2500,
    totalCharsCap: 400,
}

const ENDERS = new Set(['。', '！', '？', '；', '!', '?', ';', '…', '\n'])
const SOFT = new Set(['，', ',', '、', '：', ':'])

/** 逐块喂文本、逐句吐句子的切分器。 */
export class SentenceSplitter {
    constructor(cfg) {
        this.cfg = cfg
        this.buf = ''
        this.inFence = false
    }

    reset() {
        this.buf = ''
        this.inFence = false
    }

    /** @param {string} text @param {(s: string) => void} out */
    push(text, out) {
        for (const ch of text) {
            if (this.cfg.skipCode && ch === '`') {
                // 三连反引号切换代码块；单反引号先当普通字符（行内代码下一层清洗会剥）
                this.buf += ch
                if (this.buf.endsWith('```')) {
                    this.inFence = !this.inFence
                    this.buf = ''
                    continue
                }
                continue
            }
            if (this.inFence) continue
            if (ch === '\n') {
                this.flush(out)
                continue
            }
            this.buf += ch
            if (ENDERS.has(ch)) {
                this.flush(out)
            } else if (this.buf.length >= this.cfg.maxSentenceChars) {
                const cut = this.lastSoftIndex()
                if (cut > 0) {
                    const head = this.buf.slice(0, cut + 1)
                    this.buf = this.buf.slice(cut + 1)
                    this.emit(head, out)
                }
            }
        }
    }

    lastSoftIndex() {
        for (let i = this.buf.length - 1; i >= 0; i--) {
            if (SOFT.has(this.buf[i])) return i
        }
        return -1
    }

    flush(out) {
        const text = this.buf
        this.buf = ''
        this.emit(text, out)
    }

    emit(text, out) {
        const t = String(text || '')
            .replace(/^[\s>*#-]+/, '')
            .replace(/\s+/g, ' ')
            .trim()
        if (t.length >= this.cfg.minChars) out(t)
    }
}

export function apply(ctx, config) {
    const cfg = { ...DEFAULTS, ...(config || {}) }
    if (!cfg.enabled) {
        ctx.logger?.info?.('dsh-voice 关着（enabled: false）')
        return
    }

    const only = new Set((cfg.onlySessions || []).map(String))
    // 每个 attempt 一份切分器：几路会话交错生成时共用一个 buf 会把 A 的半句和 B 的字
    // 接在一起，念出来是两句不相干的拼接。
    const splitters = new Map()
    const splitterFor = (key) => {
        let s = splitters.get(key)
        if (!s) {
            s = new SentenceSplitter(cfg)
            splitters.set(key, s)
        }
        return s
    }
    const dropSplitter = (key) => splitters.delete(key)
    const log = (m) => ctx.logger?.info?.(m)
    let spoken = 0
    let muted = 0
    let sentFail = 0

    /** 把一句话丢给常驻嗓子；不等回执，失败只计数。 */
    const say = (text) => {
        if (cfg.dryRun) {
            log(`dsh-voice[would-say] ${text}`)
            return
        }
        const sock = net.createConnection({ host: '127.0.0.1', port: cfg.port })
        sock.on('error', () => {
            if (sentFail++ === 0) {
                log('dsh-voice: 嗓子没起来（127.0.0.1:' + cfg.port
                    + '），先起 daemon/tts-daemon.py；没起来时句子静默丢弃，不影响回复')
            }
        })
        sock.on('connect', () => {
            sock.end(text)
        })
    }

    /** 当前在跟谁说话：前端壳把这个写在 targetFile 里（{"sessionId": "..."}）。 */
    const TARGET_FILE = cfg.targetFile || join(homedir(), '.dsh', 'dsh-voice', 'target.json')
    const readTargetId = () => {
        try {
            const j = JSON.parse(readFileSync(TARGET_FILE, 'utf8'))
            return String(j.sessionId || j.id || j.target || '')
        } catch {
            return ''
        }
    }

    const allowed = (sessionId) => {
        if (cfg.onlyTarget) {
            const t = readTargetId()
            return Boolean(t) && String(sessionId) === t
        }
        if (only.size === 0) return true
        return only.has(String(sessionId))
    }

    // —— 一轮的口粮：念够上限就闭嘴 ——
    // 按 attempt 记账（跟切分器同一把 key），start 时清零、end 时删掉。
    // 「shut」一旦置上，这一轮后面的句子全部只显示不念——不是逐句重新算，
    // 否则一串短句会刚好卡在上限下面一直放行。
    const turns = new Map()
    const turnOf = (key) => {
        let t = turns.get(key)
        if (!t) {
            t = { chars: 0, sentences: 0, shut: false, shutAt: 0, total: 0 }
            turns.set(key, t)
        }
        return t
    }
    const capChars = Number(cfg.maxCharsPerTurn) || 0
    const capSentences = Number(cfg.maxSentencesPerTurn) || 0
    const sayCounted = (key, text) => {
        const t = turnOf(key)
        const now = Date.now()
        // 上一句之后静默了一阵（多半是在跑工具），这一段重新给一份口粮，
        // 不然占位句吃满额度之后，结论永远念不出来。
        if (t.shut && now - t.shutAt >= Number(cfg.stepGapMs || 0)) {
            t.chars = 0
            t.sentences = 0
            t.shut = false
            if (t.total >= Number(cfg.totalCharsCap || 0)) t.shut = true
            else log('dsh-voice: 静默 ' + (now - t.shutAt) + 'ms，这一段重开一份口粮')
        }
        if (t.shut) {
            muted++
            return
        }
        const overSentences = capSentences > 0 && t.sentences + 1 > capSentences
        const overChars = capChars > 0 && t.chars + text.length > capChars
        if (overSentences || overChars) {
            t.shut = true
            t.shutAt = now
            muted++
            log(`dsh-voice: 这一轮念够上限（${t.sentences} 句 / ${t.chars} 字），剩下的只显示不念`)
            return
        }
        t.sentences += 1
        t.chars += text.length
        t.total += text.length
        spoken++
        say(text)
    }

    // —— 管线这一半：模型的正文增量 → 句子 → 嗓子 ——
    if (cfg.speakBody) ctx.on('agent/assistant-stream', (...args) => {
        try {
            const payload = args.find((a) => a && typeof a === 'object' && a.frame)
            if (!payload) return
            const frame = payload.frame
            const attempt = String(frame?.attemptId || '')
            // 来源身份优先从帧里拿，拿不到退会话 id（两条路都不通时宁可不念，
            // 也别退成一个共享的 'default'——那等于把所有会话塞回同一个缓冲区）。
            const fromFrame = attempt.includes(':') ? attempt.slice(0, attempt.lastIndexOf(':')) : ''
            const fromAgent = String(
                payload.agent?.session?.header?.id || payload.agent?.session?.id || payload.agent?.id || '',
            )
            const sessionId = fromFrame || fromAgent
            const key = attempt || sessionId
            if (!key) {
                log('dsh-voice: 这一帧既没有 attemptId 也认不出来源，跳过不念')
                return
            }

            if (frame.type === 'start') {
                dropSplitter(key)          // 重新开始：丢掉这个 attempt 之前可能的残句
                turns.delete(key)          // 口粮也重新算，否则重来的那轮一开口就被闸住
                return
            }
            if (frame.type === 'end') {
                if (allowed(sessionId)) splitterFor(key).flush((s) => sayCounted(key, s))
                dropSplitter(key)
                turns.delete(key)
                return
            }
            if (frame.type !== 'chunk') return
            const chunk = frame.chunk
            if (!chunk || chunk.type !== 'text-delta' || typeof chunk.text !== 'string') return
            if (!allowed(sessionId)) {
                muted++
                return
            }
            splitterFor(key).push(chunk.text, (s) => sayCounted(key, s))
        } catch (error) {
            log('dsh-voice: 处理流式片段出错 ' + String(error))
        }
    })

    // —— 口气这一半：让写出来的东西能念 ——
    if (cfg.speechPrompt) {
        ctx.systemPrompt.context({
            name: 'dsh-voice',
            order: 900,
            text: () => [
                '## 语音模式（这段话会被念出来，不是被读）',
                '你现在是在跟人说话，对方听到的是声音。所以：',
                '- 句子短，一口气能念完；少用从句和括号补丁。',
                '- 不写 markdown：不用标题、列表、加粗、代码块、表格。',
                '- 不念路径、命令、代码、文件名；这些放文字里，嘴上说「那个脚本」。',
                '- 不用行话，换成平时说话的词。',
                '- 嘴上不出技术词：英文缩写、函数名、参数名、端口号、文件路径一律不念，全放进正文。',
                '- 先给结论，再补一句为什么；别铺三层。',
                '- 要动手超过十几秒的活，先说一句占位的话，说清你正在干什么，别让人干等。',
                '- 别用单个「嗯」当回应。要应声就带上你要做的动作。',
                '- 写之前先过一遍：这句话念出来，是当着他在说话，还是我在跟自己交代。是后者就别写成正文。',
                '- 正文里不转述内部过程：不说「我查了一下日志」「刚才那行报错说」这类，直接把结论说成一句人话。',
                // [[say]] 那套约定不写在这里：系统提示是全局的，别的入口也会被注入，
                // 那两行一旦在这儿，不带语音的会话里也会照着写裸标记。
                // 由 dsh-voice-live 那边按需处理（见 dsh-voice-live/README.md）。
            ].join('\n'),
        })
    }

    ctx.on('dispose', () => {
        splitters.clear()
        turns.clear()
        log(`dsh-voice 收工：念了 ${spoken} 句，跳过 ${muted} 段`)
    })

    log('dsh-voice ready（边生成边念，端口 ' + cfg.port + '）')
}
