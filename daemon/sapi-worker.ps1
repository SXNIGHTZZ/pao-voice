# coding=utf-8
# sapi-worker.ps1 —— Windows 自带语音（SAPI5）的常驻合成工。
#
# 由 tts-daemon.py 起一次、之后一直活着：
#   进（stdin）：每行一条 base64，解出来是 UTF-8 的一句中文
#   出（stdout）：先一行 ASCII 长度 `<字节数>`，紧接着就是这么多字节的 WAV
#   出错就回一行 `ERR <原因>`（长度行和错误行都只走 ASCII，不会和二进制掺在一起）
#
# 为什么用 base64 走管道：Windows 上管道默认走系统代码页（中文机常见 936），
# 直接喂 UTF-8 的中文会变问号——而且是那种「合成成功、但你听不见一个字」的安静失败。
# base64 全是 ASCII，两头都不会被转码。
#
# 为什么要常驻：powershell 启动一次就几百毫秒，比合成本身还长。
#
# 用哪个音色：优先中文音色，找不到就用系统默认，别一上来就报错——
# 英文系统上至少还能念英文，总比一句不出强。

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Speech

$stdout = [Console]::OpenStandardOutput()
$stdin = [Console]::OpenStandardInput()

function Write-Line([string]$s) {
    $b = [Text.Encoding]::ASCII.GetBytes($s + "`n")
    $stdout.Write($b, 0, $b.Length)
    $stdout.Flush()
}

$syn = New-Object System.Speech.Synthesis.SpeechSynthesizer

# 音色优先级：命令行给的 > 第一个中文音色 > 系统默认
$want = $env:SAPI_VOICE
$picked = $null
if ($want) {
    try { $syn.SelectVoice($want); $picked = $want } catch { }
}
if (-not $picked) {
    $zh = $syn.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh-*' } | Select-Object -First 1
    if ($zh) {
        try { $syn.SelectVoice($zh.VoiceInfo.Name); $picked = $zh.VoiceInfo.Name } catch { }
    }
}
if (-not $picked) {
    $picked = $syn.Voice.Name
}

# 语速：SAPI 的 Rate 是 -10..10，0 是原速。1.1 倍大概对应 +1 档。
$rate = 0
if ($env:SAPI_RATE) { [void][int]::TryParse($env:SAPI_RATE, [ref]$rate) }
$syn.Rate = [Math]::Max(-10, [Math]::Min(10, $rate))

Write-Line "READY $picked"

$reader = New-Object System.IO.StreamReader($stdin, [Text.Encoding]::ASCII)
while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }          # 上端关了，收工
    $line = $line.Trim()
    if ($line -eq '') { continue }
    if ($line -eq 'QUIT') { break }
    try {
        $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
        $ms = New-Object System.IO.MemoryStream
        $syn.SetOutputToWaveStream($ms)
        $syn.Speak($text)
        $syn.SetOutputToNull()
        $bytes = $ms.ToArray()
        $ms.Dispose()
        if ($bytes.Length -eq 0) { Write-Line 'ERR empty'; continue }
        Write-Line "$($bytes.Length)"
        $stdout.Write($bytes, 0, $bytes.Length)
        $stdout.Flush()
    }
    catch {
        $syn.SetOutputToNull()
        Write-Line ("ERR " + $_.Exception.Message.Replace("`n", ' ').Replace("`r", ' '))
    }
}
