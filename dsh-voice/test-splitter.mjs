// 切句器的单元测试：不进宿主也能跑，不出声、不联网。
// 判据（照 index.js 里写死的边界来）：
//   1. 一句话在句末标点处立刻吐出来，不等整段
//   2. 超长句在逗号处先断
//   3. ``` 代码块整块不念
//   4. 两个会话交错的字符不会拼进同一句
//   5. 太短的碎句不念
import { SentenceSplitter } from './index.js'

const cfg = { maxSentenceChars: 38, minChars: 3, skipCode: true }
let pass = 0
let fail = 0

function check(name, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want)
    if (ok) { pass++; console.log('  ✓ ' + name) }
    else { fail++; console.log('  ✗ ' + name + '\n    得到 ' + JSON.stringify(got) + '\n    期望 ' + JSON.stringify(want)) }
}

function collect(chunks) {
    const s = new SentenceSplitter(cfg)
    const out = []
    for (const c of chunks) s.push(c, (x) => out.push(x))
    s.flush((x) => out.push(x))
    return out
}

console.log('=== 1. 逐块喂，句子一到齐就吐 ===')
check('两句分三块喂', collect(['我在这儿呢。', '你', '听得到吗？']), ['我在这儿呢。', '你听得到吗？'])

console.log('=== 2. 长句在逗号处断 ===')
const long = '这是一句故意写得很长的话，它超过了三十八个字的上限，所以应该在逗号那里先断开一截，剩下的再说。'
const got = collect([long])
check('切成两段以上', got.length >= 2, true)
check('每段不超过上限太多', got.every((s) => s.length <= cfg.maxSentenceChars + 2), true)

console.log('=== 3. 代码块不念 ===')
check('围栏里的字被跳过', collect(['前面一句。', '```js', 'const a = 1;', '```', '后面一句。']), ['前面一句。', '后面一句。'])

console.log('=== 4. 两个 attempt 交错，不能串台 ===')
const a = new SentenceSplitter(cfg)
const b = new SentenceSplitter(cfg)
const outA = []
const outB = []
a.push('会话甲说前半句，', (x) => outA.push(x))
b.push('会话乙完全不相干。', (x) => outB.push(x))
a.push('后半句结束。', (x) => outA.push(x))
check('甲只拿到自己的', outA, ['会话甲说前半句，后半句结束。'])
check('乙只拿到自己的', outB, ['会话乙完全不相干。'])

console.log('=== 5. 碎句过滤 ===')
check('太短的不要', collect(['嗯。', '好的。']), ['好的。'])

console.log(`\n${fail === 0 ? '全过' : '有失败'}：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
