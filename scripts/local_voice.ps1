$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$request = [Console]::ReadLine() | ConvertFrom-Json
if ($request.language -notin @('en','de') -or -not $request.text -or $request.text.Length -gt 2000) { throw 'Invalid speech request' }
$synth = [Windows.Media.SpeechSynthesis.SpeechSynthesizer,Windows.Media.SpeechSynthesis,ContentType=WindowsRuntime]::new()
$voices = [Windows.Media.SpeechSynthesis.SpeechSynthesizer,Windows.Media.SpeechSynthesis,ContentType=WindowsRuntime]::AllVoices
$voice = $voices | Where-Object Language -like "$($request.language)-*" | Select-Object -First 1
if (-not $voice) { throw 'No installed local voice for requested language' }
$synth.Voice = $voice
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Length -eq 1 -and $_.GetGenericArguments().Length -eq 1 } | Select-Object -First 1
$operation = $synth.SynthesizeTextToStreamAsync([string]$request.text)
$task = $asTask.MakeGenericMethod([Windows.Media.SpeechSynthesis.SpeechSynthesisStream,Windows.Media.SpeechSynthesis,ContentType=WindowsRuntime]).Invoke($null,@($operation))
$stream = $task.GetAwaiter().GetResult()
$inputStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
$out = [System.IO.MemoryStream]::new()
try {
    $inputStream.CopyTo($out)
    [Console]::WriteLine([Convert]::ToBase64String($out.ToArray()))
} finally {
    $out.Dispose(); $inputStream.Dispose(); $stream.Dispose(); $synth.Dispose()
}
