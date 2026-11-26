# pao-voice —— 给 DeepSeek Harness 的语音对话

模型一边写，这边一边念。第一句话写完就出声，不用等整篇回复落定。

这个仓库里有两个包，各自能跑，也能一起用：

| 目录 | 包名 | 干什么 |
| --- | --- | --- |
| [`dsh-voice/`](dsh-voice/) | `dsh-voice` | 切句 + 喂嗓子 + 口气提示（让回复说人话，别写 markdown） |
| [`dsh-voice-live/`](dsh-voice-live/) | `dsh-voice-live` | 只做「边写边念」，并把「已经念过哪一段」写成共享标记 |
| [`daemon/`](daemon/) | — | 常驻嗓子：收一句文本就合成 + 播放（**必需**，两个包都靠它出声） |
| [`examples/`](examples/) | — | 两段真实合成出来的样例音频 |

> 这两个包**没有发布到 npm**。别 `npm i dsh-voice`（那可能是别人的同名包），按下面的装法用 `link:` 挂本地目录。

---

## 为什么是「边生成边念」

原来的做法是：等整轮回复写完 → 把整段丢给 TTS → 等它合成 → 播放。
中间那段时间全是静音。实测一段正常长度的回答，这个等待是 7~71 秒（看长度和模型），
而人说话时不会先沉默十几秒再一口气讲完。

新的做法是挂在宿主的 `agent/assistant-stream` 事件上。模型生成时每来一小段正文就发一帧：

```js
{ type: 'chunk', attemptId: '<sessionId>:<attempt>', chunk: { type: 'text-delta', index, text: '…' } }
```

插件订阅它，把正文攒起来，**凑够一句就立刻送给嗓子**；后面的句子跟模型生成同时进行。
嗓子那边边收边播，于是「第一句话写完」到「耳朵听见」之间只剩合成那一下的工夫。

另外还有一半是「口气」：往系统提示里压一段规则，让模型别写 markdown、别堆行话、
句子短下来。不这么干，念出来的是「投递口径链路判据」和一堆星号。

## 首句延迟：实测多少

不写估算，写量出来的。跑 `node test-latency.mjs`，它会真起嗓子、真合成，
量三段（单位毫秒）：

```
第一段文字到达 → daemon 收到第一句：42 / 41 / 42 / 41 / 42，中位 42
daemon 收到 → 第一个音频字节：      40 / 41 / 39 / 48 / 38，中位 40
── 第一段文字到达 → 合成出第一个音：82 / 82 / 81 / 89 / 80，中位 82
── 第一段文字到达 → 播放器起来：    84 / 85 / 83 / 92 / 82，中位 84
对照：整串文字全部喂完要 162ms（等整段再合成的话，至少等到这儿）
```

**量法**：干净目录（只有这个仓库里的文件）、发布默认配置（下面那张表的默认值）、
Windows 自带 SAPI 后端、5 次，取中位。`test-latency.mjs` 一帧一帧喂带时间戳的
`text-delta`（每块间隔 40ms，模拟模型的出字速度），时间戳由 daemon 自己打在日志里
（`[req] ms=…` / `[first] ms=…` / `[play] ms=…`），两边同一个时钟，不靠人眼估算。

**这个数不包含什么**：不含模型生成第一句话本身要的时间（那取决于模型和网速），
也不含音频设备自己的缓冲（几十毫秒量级）。所以真实体感 = 模型写出第一句的时间 + 84ms 左右。

想自己复现：

```sh
cd dsh-voice
node test-latency.mjs --runs 5
```

换 `edge` 后端、换语速、换机器，数字都会变——变多少也得自己量，别抄这里。

## 边界（念什么、不念什么）

这些不是随意定的，每条都是踩过才写下来的：

| 情况 | 行为 | 为什么 |
| --- | --- | --- |
| `reasoning-delta`（思考过程） | 不念 | 思考是给自己看的，念出来全是没头没尾的碎片 |
| ` ``` ` 代码块 | 整块跳过 | 念代码是噪音，而且会让切句错位 |
| 单句超过 `maxSentenceChars`（38） | 在最近的逗号处先断一截 | 一口气念完一整段长句，人听不懂也换不过气 |
| 短于 `minChars`（3） | 不念 | 挡掉单个「嗯」「好」这类没有信息量的回声 |
| 一轮念够 `maxCharsPerTurn` / `maxSentencesPerTurn` | 闭嘴，剩下的只显示不念 | 没有这个闸，一份长报告会被整篇念出来——那正是要解决的问题 |
| 静默超过 `stepGapMs`（2500） | 这一段重开一份口粮 | 中间在跑工具，占位句不该把额度吃光，否则结论永远念不出来 |
| 嗓子没起来 | **静默丢**，只记一次日志 | 宁可不出声，也不能因为念不出来拖慢整轮回复 |
| 多会话并行 | **每个 attempt 一份切分器** | 共用一个缓冲区会把 A 的半句和 B 的字接在一起，念出来是两句不相干的拼接 |
| 帧里既没有 `attemptId` 也认不出会话 | 跳过不念 | 认不出来源就念，等于往别人耳朵里塞东西 |

## 装法

前提：DeepSeek Harness（`engines.dsh: >=0.2.2-0 <0.3.0`）、Node 18+、Python 3.9+。

### 第 1 步：起嗓子

嗓子是一个独立的 Python 脚本，跟插件不是一个进程（这样合成模型只加载一次，
不用每句话重付启动开销）。

```sh
git clone <这个仓库>
cd pao-voice
python daemon/tts-daemon.py
```

Windows 上默认用系统自带的 SAPI 语音，**不用装任何东西、不联网**，装完就有中文音色
（系统语言包里有的话，一般是「Microsoft Huihui Desktop」）。
其他系统、或者想听更自然的中文，见下面「嗓子」那一节。

起来之后它会打印一行 `就绪 tcp://127.0.0.1:47831（后端 sapi，音色 …）`。

### 第 2 步：挂插件

只装一个就够。想让回复直接出声，装 `dsh-voice`：

```jsonc
// ~/.dsh/profiles/<你的 profile>/package.json
{
  "dependencies": {
    "dsh-voice": "link:/绝对路径/pao-voice/dsh-voice"
  },
  "dsh": {
    "profile": {
      "bundles": ["…原有的…", "dsh-voice"]
    }
  }
}
```

想「正文给眼睛看、嘴上另说一版」（用 `[[say]]` 标出来），装 `dsh-voice-live`，
并把 `dsh-voice` 的 `speakBody` 关掉；只装 `dsh-voice-live` 也行。

### 第 3 步：装依赖并重启

```sh
pnpm install
```

然后**重启 DSH**。新插件没法热贴进去（改已装插件的代码才用得上热重载）。

### 第 4 步：确认它活着

对着模型说一句话，听到声音就成。没声音先看三处：

1. 嗓子在不在：`python daemon/tts-daemon.py` 的窗口还开着吗；
2. 插件日志里有没有 `dsh-voice ready`;
3. 有没有 `嗓子没起来` —— 那就说明插件在、嗓子没在（这是设计好的：不出声也不拖慢回复）。

## 配置

### `dsh-voice`

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉就什么都不做 |
| `port` | `47831` | 嗓子端口，跟 daemon 的 `--port` 对齐 |
| `speakBody` | `true` | 念正文。跟 `dsh-voice-live` 一起用时改成 `false`，否则同一句念两遍 |
| `maxSentenceChars` | `38` | 单句超过这么长就在逗号处先断 |
| `minChars` | `3` | 短于这个字数不念 |
| `maxCharsPerTurn` | `120` | 一轮最多念多少字 |
| `maxSentencesPerTurn` | `6` | 一轮最多念几句 |
| `stepGapMs` | `2500` | 静默超过这么久，这一段重开一份口粮 |
| `totalCharsCap` | `400` | 一轮总量硬顶（防着一路重开把报告念完） |
| `speechPrompt` | `true` | 往系统提示里压「说人话」那段 |
| `onlyTarget` | `false` | 只念 `targetFile` 里那条会话 |
| `targetFile` | `~/.dsh/dsh-voice/target.json` | 前端壳写 `{"sessionId": "…"}` 进来，`onlyTarget` 打开时按它过滤 |
| `onlySessions` | `[]` | 只念这些 sessionId；空 = 不限 |
| `skipCode` | `true` | 跳过代码块 |
| `dryRun` | `false` | 只往日志写「要念什么」，不出声（调口气时用） |

### `dsh-voice-live`

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `port` | `47831` | 嗓子端口 |
| `maxChars` | `300` | 一次最多念多少字 |
| `maxSentences` | `20` | 一次最多念几句 |
| `requireMarker` | `false` | `false` = 没有 `[[say]]` 就念正文；`true` = 只念 `[[say]]...[[/say]]` |
| `targetFile` | `~/.dsh/dsh-voice/target.json` | **文件存在**就只念那一条会话；不存在就不限会话 |
| `stateFile` | `~/.dsh/dsh-voice-live/spoken.json` | 「已经念过哪一段」的标记，给前端壳读 |

`[[say]]` 的约定：标记要写在**正文最前面**才算数。为什么不全文搜索——正文是边生成边念的，
等走到一半才发现有标记，前面那些早念出去了，等于两边各念一遍。

## 嗓子（`daemon/`）

### 协议

裸 TCP，一行一条 UTF-8 文本。插件那边就是 `net.createConnection(...).end(text)`——
连上、写一句、关连接，不等回执。

| 发什么 | 效果 |
| --- | --- |
| `/ping` | 回一行 `pong`（探活） |
| `/stop` | 掐掉正在念的，并清空队列 |
| `/silent on` / `/silent off` | 只合成不出声 / 恢复出声（不带参数就是翻转） |
| `/quit` | 进程退出 |
| 其它任意文本 | 当成一句话念出来 |

手敲一句试试（PowerShell）：

```powershell
$c = New-Object Net.Sockets.TcpClient('127.0.0.1', 47831)
$s = $c.GetStream()
$b = [Text.Encoding]::UTF8.GetBytes('你好呀')
$s.Write($b, 0, $b.Length); $s.Close(); $c.Close()
```

Python 一行版：

```sh
python -c "import socket;s=socket.create_connection(('127.0.0.1',47831));s.sendall('你好呀'.encode());s.close()"
```

### 后端

| `--backend` | 要什么 | 适合 |
| --- | --- | --- |
| `sapi`（默认） | 什么都不用装（Windows 自带 SAPI5） | 装了就能听见，不联网 |
| `edge` | `pip install edge-tts`，需要联网 | 想让中文更自然（`zh-CN-XiaoxiaoNeural` 之类） |
| `cmd` | 你自己的合成器 | piper / sherpa-onnx / 自建服务 / 系统的 `say`、`espeak-ng` |

`--cmd` 的约定是：**文本从 stdin 进去**。

- 命令往 stdout 吐音频字节 → 嗓子接过来播放（配合 `--cmd-format` / `--cmd-rate`）；
- 命令自己负责出声（stdout 空）→ 嗓子把它跑完就算说完。

```sh
# macOS / Linux 自带的：让 say / espeak-ng 自己出声
python daemon/tts-daemon.py --cmd 'say -v Tingting'
python daemon/tts-daemon.py --cmd 'espeak-ng -v cmn'

# piper：吐裸 PCM 给嗓子播
python daemon/tts-daemon.py --cmd 'piper -m zh_CN-huayan-medium.onnx --output-raw' --cmd-rate 22050
```

有没有声音，`ffplay` / `mpv` / `afplay` / `aplay` 至少得有一个（在 PATH 里）。
一个都没有时嗓子会明确说一句「找不到播放器，这次只合成不出声」，不会假装成功。

其它常用参数：`--port`、`--voice`、`--speed 1.1`、`--volume 60`、`--silent`（只合成）、
`--out a.wav`（存文件、不播放）、`--once '一句话'`（合成一句就退出，不起服务）。

## 自检

三个脚本都能在没有 DSH 宿主的情况下跑：

```sh
cd dsh-voice
node test-splitter.mjs     # 切句器 7 条：切句、长句断、代码块、不串台、碎句过滤
node test-live.mjs         # 假嗓子 10 条：正文切句、思考不念、代码块跳过、上限、不串台、嗓子没起来
node test-latency.mjs      # 真起嗓子量延迟（会出声；PAO_TTS_SILENT=1 可静音）

cd ../dsh-voice-live
node test-live.mjs         # 7 条：无标记念正文 / 标记优先 / requireMarker / targetFile 两态
```

`test-latency.mjs` 要 Python（它会真起嗓子）；`test-splitter.mjs` 和两个 `test-live.mjs`
只用 Node，不联网、不出声。

## 样例音频

[`examples/sample-sapi.wav`](examples/sample-sapi.wav) 和 [`examples/sample-edge.mp3`](examples/sample-edge.mp3)
是同一个句子（「诶，你说话我这边就出声了，不用等整段写完。」）在两个后端上的真实合成结果，
未做任何后期处理：

| 文件 | 后端 | 时长 | 大小 |
| --- | --- | --- | --- |
| `sample-sapi.wav` | `sapi`（Windows 自带，音色 Microsoft Huihui Desktop） | 5.68 秒 | 245 KB |
| `sample-edge.mp3` | `edge`（`zh-CN-XiaoxiaoNeural`） | 4.49 秒 | 26 KB |

SAPI 那个偏生硬，胜在零依赖；edge 那个自然得多，代价是要联网装一个包。

## 已知限制

- **只处理文本增量**。模型如果只给整段、不给 `text-delta`，这个插件帮不上忙。
- **一轮有上限**，这是故意的。想听完整篇，就得自己把上限调大——调大之后「长报告被整篇念出来」
  这个问题会回来。
- **`speechPrompt` 是提示注入，不是硬改输出**。模型仍然可能写出书面语，只是概率低。
- `sapi` 后端只有 Windows 有；其他系统上默认要显式换 `--backend edge` 或 `--cmd`。
- 嗓子没起来时是**静默丢**：这是有意的取舍，代价是「装好了但不响」不会报错，只能看日志。

## 许可

MIT © 2026 小泡 (Pao)。见 [LICENSE](LICENSE)。
