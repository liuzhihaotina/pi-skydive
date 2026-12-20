# A local CPU-only Windows.Media.Ocr peer. No file paths, desktop access or input actions.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType=WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function awaitResult($operation, $type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    if (!$task.Wait(5000)) { throw 'timeout' }
    return $task.Result
}
$engines = @{}
while ($null -ne ($line=[Console]::ReadLine())) {
    try {
        if ($line.Length -gt 6000000) { throw 'oversize' }
        $request = $line | ConvertFrom-Json
        $language = [string]$request.language
        if ($language -cnotin @('zh-Hans-CN','en-US')) { throw 'language' }
        if (!$engines[$language]) {
            $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($language))
            if (!$engine) { [Console]::WriteLine('{"error":"language"}'); continue }
            $engines[$language] = $engine
        }
        $engine = $engines[$language]
        $memory = [IO.MemoryStream]::new([Convert]::FromBase64String($request.png),$false)
        $stream = $null; $bitmap = $null
        try {
            $stream = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
            $decoder = awaitResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
            if ($decoder.PixelWidth -gt 2048 -or $decoder.PixelHeight -gt 4096) { throw 'size' }
            $bitmap = awaitResult ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
            $result = awaitResult ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            $words = @(foreach ($row in $result.Lines) {
                foreach ($word in $row.Words) {
                    $b = $word.BoundingRect
                    [pscustomobject]@{text=$word.Text;x=[int]$b.X;y=[int]$b.Y;width=[int]$b.Width;height=[int]$b.Height}
                }
            })
            if ($words.Count -gt 512) {throw 'too many words'}
            [Console]::WriteLine((@{words=$words} | ConvertTo-Json -Depth 4 -Compress))
        } finally {
            if ($bitmap) {$bitmap.Dispose()}; if ($stream) {$stream.Dispose()}; $memory.Dispose()
        }
    } catch {
        [Console]::WriteLine('{"error":"unavailable"}')
    } finally {
        $line=$null; $request=$null; $words=$null; $word=$null; $row=$null; $result=$null; $decoder=$null; $memory=$null
    }
}
