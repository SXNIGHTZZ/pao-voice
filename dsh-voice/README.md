# dsh-voice

DeepSeek Harness 的语音对话插件：**边生成边念** —— 模型写完第一句就出声，不等整篇写完。
顺带往系统提示里压一段「你是被听见的、不是被读的」，把回复的口气拽回口语。

完整说明（原理、边界表、配置表、自检命令、嗓子的装法）在仓库根目录的
[README.md](../README.md)。这里只放最短的那条路。

## 最短的用法

1. 起嗓子（仓库根目录那份，跟本包同级）：

   ```sh
   python ../daemon/tts-daemon.py
   ```

2. 把本目录挂进 profile：

   ```jsonc
   // ~/.dsh/profiles/<你的 profile>/package.json
   "dependencies":  { "dsh-voice": "link:/path/to/pao-voice/dsh-voice" },
   "dsh": { "profile": { "bundles": [ "dsh-voice" ] } }
   ```

3. `pnpm install`，重启 DSH。

## 自检

```sh
node test-splitter.mjs     # 切句器 7 条，不用宿主、不出声
node test-live.mjs         # 假嗓子联调 10 条：切句、跳过、上限、不串台
node test-latency.mjs      # 真起嗓子，量「第一段文字到达 → 第一个音」多少毫秒
```

## 只装这一个包会怎样

默认配置就是「念正文」：模型写出来的东西边写边念，长报告会在
120 字 / 6 句处停住（剩下的只显示）。想「正文给眼睛看、嘴上另说一版」，
再装 [dsh-voice-live](../dsh-voice-live)，并把本包的 `speakBody` 关掉。

MIT © 2026 小泡 (Pao)
