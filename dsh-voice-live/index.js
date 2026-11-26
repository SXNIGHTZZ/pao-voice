/**
 * dsh-voice-live —— 语音对话的宿主侧：订阅生成流，边写边念，并把「已经念过哪一段」写到盘上
 *
 * 它跟 dsh-voice 是两个包，各管一头：
 *   dsh-voice       —— 管线 + 口气提示（把正文切句、喂嗓子；顺手让模型说人话）
 *   dsh-voice-live  —— 只做「边写边念」这一条，念完把标记落盘，给前端壳对齐用
 *
 * 两个都装也行，但**只能有一个负责念**：一起装的时候把 dsh-voice 的 speakBody 关掉，
 * 让这个包念，否则同一句话会被念两遍。只装 dsh-voice 的人不需要这个包。
 *
 * 它不认识任何具体的壳：目标会话从 targetFile 读（那是「现在在跟谁说话」的共享状态）。
 * 文件不存在就不限会话；哪天壳换成别的东西，只要那个文件还在，这条照样工作。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { attachVoiceLive } from './lib/voice-live.js'

export const name = 'dsh-voice-live'

const HOME = homedir()
const DEFAULT_TARGET_FILE = join(HOME, '.dsh', 'dsh-voice', 'target.json')
const DEFAULT_STATE_DIR = join(HOME, '.dsh', 'dsh-voice-live')

export function apply(ctx, config) {
    // 口粮 300 字 / 20 句：嘴上那版要说全，不是摘要。仍然有上限，防的是整份报告被整篇念出来。
    const cfg = {
        port: 47831,
        maxChars: 300,
        maxSentences: 20,
        requireMarker: false,
        targetFile: DEFAULT_TARGET_FILE,
        stateFile: join(DEFAULT_STATE_DIR, 'spoken.json'),
        ...(config || {}),
    }
    const log = (m) => ctx.logger?.info?.(m)

    /** 读「现在该念给谁听」。读不到（文件不存在 / 没这个字段）就返回 null——不限会话。 */
    const readTarget = () => {
        try {
            const j = JSON.parse(readFileSync(cfg.targetFile, 'utf8'))
            const id = String((j && (j.sessionId || j.id || j.target)) || '')
            return id || null
        } catch {
            return null
        }
    }

    // 念过哪一段：壳在整轮结束后还会按老规矩再念一次，读这个标记就知道该跳过。
    // 写到文件而不是内存，是因为壳和插件不是一个进程，只能靠盘上这一份对齐。
    // 除了 voice-live 给的 { at, attempt, text }，还要自己补一个 sessionId：
    // 壳那边只认「同一条会话 + 90 秒内」的印，不然一次写入就永久成立。
    const writeSpoken = (info) => {
        try {
            mkdirSync(dirname(cfg.stateFile), { recursive: true })
            const attempt = String((info && info.attempt) || '')
            const sessionId = String(
                (info && info.sessionId)
                || (attempt.includes(':') ? attempt.slice(0, attempt.lastIndexOf(':')) : ''),
            )
            writeFileSync(cfg.stateFile, JSON.stringify({
                ...info, sessionId, at: Number(info && info.at) || Date.now(),
            }))
        } catch (e) {
            log('dsh-voice-live: 写已念标记失败（' + (e && e.message ? e.message : e) + '）')
        }
    }

    let off = null
    /** 上一次见到的 turn 号：同一轮里好几段 attempt 共用它，只有它变了才算新一轮。 */
    let lastTurn = ''
    try {
        off = attachVoiceLive(ctx, {
            getTarget: readTarget,
            port: Number(cfg.port) || 47831,
            maxChars: Number(cfg.maxChars) || 300,
            maxSentences: Number(cfg.maxSentences) || 20,
            requireMarker: Boolean(cfg.requireMarker),
            log,
            onSpoken: (info) => writeSpoken(info),
            // 新一轮一开就把旧印抹掉，这样壳读到的「已念」只可能属于正在进行的这一轮。
            //
            // 判据必须是「turn 变了」，不是「来了一帧 start」——一轮里模型会写好几段
            // （tool 往返一次就是一段，每段一个 attempt），按段清零会把同一轮前半段的印也冲掉，
            // 壳于是以为这轮没念过、整轮再念一遍，前半段就被念两遍。
            onRoundStart: (info) => {
                const turn = info && info.turn !== undefined ? String(info.turn) : ''
                if (turn && turn === lastTurn) return
                lastTurn = turn
                // 开局写一条「本轮归语音通道管」的印：它没有 text，压不住任何东西，
                // 只是把「这一轮谁负责」写在盘上，供排查用。真正防重复的是下面
                // onSpoken 写的那条（带 text 和 at）。
                writeSpoken({
                    attempt: info && info.attempt,
                    sessionId: info && info.sessionId,
                    turn,
                    handled: true,
                    at: Date.now(),
                })
            },
        })
        log('dsh-voice-live 已挂上（订阅 agent/assistant-stream）')
    } catch (e) {
        log('dsh-voice-live 挂载失败：' + (e && e.message ? e.message : e))
    }

    ctx.on('dispose', () => {
        try {
            if (typeof off === 'function') off()
        } catch {
            /* 已经断了 */
        }
    })
}
