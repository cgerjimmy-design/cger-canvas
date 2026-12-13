$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$req = [Console]::ReadLine() | ConvertFrom-Json
if ($req.op -eq "speak") {
    $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try {
        $voice.SetOutputToDefaultAudioDevice()
        $voice.Speak([string]$req.text)
    } finally { $voice.Dispose() }
} elseif ($req.op -eq "listen") {
    $culture = [System.Globalization.CultureInfo]::GetCultureInfo("zh-CN")
    $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine($culture)
    try {
        $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
        $rec.SetInputToDefaultAudioDevice()
        $result = $rec.Recognize()
        if (!$result) {exit 2}
        [Console]::WriteLine($result.Text)
    } finally { $rec.Dispose() }
}
