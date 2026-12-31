# Hifabu Windows x64 release installer. The publisher embeds the manifest and wraps the UTF-8 source.
# HIFABU_INSTALL_HANDOFF lets the updater grant its lock after asset preparation.
& {
    $ErrorActionPreference = 'Stop'
    $manifestText = @'
@HIFABU_RELEASE_MANIFEST@
'@
    $step = '检查系统和安装目录'
    $remedy = '请在 Windows x64 的 PowerShell 5.1 中重试，并确认安装目录可写'
    $stage = $null
    $savedEnv = @{}
    $oldPath = $env:Path
    $oldEncoding = [Console]::OutputEncoding
    $oldTls = [Net.ServicePointManager]::SecurityProtocol
    $utf8 = New-Object System.Text.UTF8Encoding
    $success = $false

    function Say($message) { [Console]::WriteLine("› $message") }

    function Get-AssetHash($file) {
        $stream = [IO.File]::OpenRead($file)
        $hasher = [Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
        finally {
            $stream.Dispose()
            $hasher.Dispose()
        }
    }

    function Set-InstallEnv($name, $value) {
        if (!$savedEnv.ContainsKey($name)) {
            $savedEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        }
        [Environment]::SetEnvironmentVariable($name, $value, 'Process')
    }

    function Invoke-InstallHelper($node, $entry, $module, $inputs, $cancelFile) {
        # Keep the helper outside the PowerShell console's Ctrl-C process group.
        # Cancellation is sent explicitly so the helper can finish its rollback.
        $info = New-Object Diagnostics.ProcessStartInfo
        $info.FileName = $node
        $info.Arguments = '--no-warnings "{0}" "{1}" "{2}"' -f $entry, $module, $inputs
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = $utf8
        $info.StandardErrorEncoding = $utf8
        $process = [Diagnostics.Process]::Start($info)
        $stdout = $process.StandardOutput.ReadLineAsync()
        $stderr = $process.StandardError.ReadLineAsync()
        $pump = {
            while ($null -ne $stdout -and $stdout.IsCompleted) {
                $line = $stdout.GetAwaiter().GetResult()
                $stdout = $null
                if ($null -ne $line) {
                    [Console]::WriteLine($line)
                    $stdout = $process.StandardOutput.ReadLineAsync()
                }
            }
            while ($null -ne $stderr -and $stderr.IsCompleted) {
                $line = $stderr.GetAwaiter().GetResult()
                $stderr = $null
                if ($null -ne $line) {
                    [Console]::Error.WriteLine($line)
                    $stderr = $process.StandardError.ReadLineAsync()
                }
            }
        }
        try {
            while (!$process.HasExited -or $null -ne $stdout -or $null -ne $stderr) {
                . $pump
                Start-Sleep -Milliseconds 25
            }
            return $process.ExitCode
        } finally {
            if (!$process.HasExited) {
                [IO.File]::WriteAllText($cancelFile, 'SIGINT', $utf8)
                while (!$process.WaitForExit(25)) { . $pump }
            }
            . $pump
            $process.Dispose()
        }
    }

    function Save-Asset($asset, $output, $name, $overrideUrl) {
        if (!$asset -or $asset.sha256 -cnotmatch '^[0-9a-f]{64}$') {
            throw "发版清单缺少 $name 的 SHA-256"
        }
        $address = if ($overrideUrl) { $overrideUrl } else { $asset.url }
        $uri = [Uri]$address
        $testSource = $env:HIFABU_INSTALL_TEST -eq '1'
        if (!$uri.IsAbsoluteUri -or $uri.UserInfo -or
            ($uri.Scheme -ne 'https' -and !($testSource -and ($uri.IsFile -or
                 ($uri.Scheme -eq 'http' -and $uri.Host -eq '127.0.0.1'))))) {
            throw "$name 的下载地址必须使用 HTTPS"
        }
        if ($env:HIFABU_OFFLINE -eq '1' -and !$uri.IsFile -and
            !($uri.Scheme -eq 'http' -and $uri.Host -eq '127.0.0.1')) {
            throw "离线模式只能从本机测试源下载 $name"
        }
        $size = if ($asset.size) { '（约 {0:N1} MB）' -f ($asset.size / 1MB) } else { '' }
        Say "正在下载 $name$size"
        for ($attempt = 1; $attempt -le 2; $attempt++) {
            try {
                if ($uri.IsFile) { Copy-Item -LiteralPath $uri.LocalPath -Destination $output -Force }
                else {
                    Invoke-WebRequest -Uri $uri -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 180 -OutFile $output
                }
            } catch {
                if ($attempt -eq 2) { throw "下载失败：$name（$address） $($_.Exception.Message)" }
                Start-Sleep -Seconds 1
                continue
            }
            $actual = (Get-AssetHash $output)
            if ($actual -ceq $asset.sha256) { Say "$name SHA-256 校验通过"; return }
            Remove-Item -LiteralPath $output -Force
        }
        throw "$name 的 SHA-256 校验不通过（期望 $($asset.sha256)，实际 $actual）"
    }

    function Expand-Package($archive, $destination, $strip) {
        $null = [IO.Directory]::CreateDirectory($destination)
        # The Windows tar build can lose non-ASCII characters in command-line paths.
        $arguments = @('-xf', (Split-Path -Leaf $archive), '-C', (Split-Path -Leaf $destination))
        if ($strip) { $arguments += '--strip-components=1' }
        Push-Location -LiteralPath $stage
        try {
            & $tar @arguments
            if ($LASTEXITCODE -ne 0) { throw "解压失败（tar.exe 退出码 $LASTEXITCODE）" }
        } finally { Pop-Location }
    }

    function Find-Executable($directory, $name) {
        $found = @(Get-ChildItem -LiteralPath $directory -Recurse -File -Filter "$name.exe")
        if ($found.Count -ne 1) { throw "压缩包必须包含一个 $name.exe" }
        return $found[0].FullName
    }

    try {
        if ($env:OS -ne 'Windows_NT' -or
            "$env:PROCESSOR_ARCHITECTURE $env:PROCESSOR_ARCHITEW6432" -notmatch '\bAMD64\b' -or
            $PSVersionTable.PSVersion -lt [Version]'5.1') {
            throw '需要 Windows x64 和 PowerShell 5.1 或更高版本'
        }
        [Console]::OutputEncoding = $utf8
        if ([Console]::IsErrorRedirected) { $ProgressPreference = 'SilentlyContinue' }
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $systemDir = if ($env:PROCESSOR_ARCHITEW6432) { 'Sysnative' } else { 'System32' }
        $tar = Join-Path $env:SystemRoot "$systemDir/tar.exe"
        if (!(Test-Path -LiteralPath $tar)) { throw '找不到 Windows 自带的 tar.exe，请更新 Windows' }
        $aliases = @{
            HIFABU_HOME = 'VK_HOME'; HIFABU_PREFIX = 'VERSEKIT_PREFIX'; HIFABU_PORT = 'VERSEKIT_PORT'
            HIFABU_SERVICE_LABEL = 'VERSEKIT_SERVICE_LABEL'; HIFABU_SERVICE_MANAGER = 'VERSEKIT_SERVICE_MANAGER'
            HIFABU_APP_URL = 'VERSEKIT_APP_URL'; HIFABU_APP_SHA256 = 'VERSEKIT_APP_SHA256'
            HIFABU_OFFLINE = 'VERSEKIT_OFFLINE'; HIFABU_NO_OPEN = 'VERSEKIT_NO_OPEN'
            HIFABU_APP_COMMIT = 'VERSEKIT_APP_COMMIT'; HIFABU_UPDATE = 'VERSEKIT_UPDATE'
        }
        foreach ($name in $aliases.Keys) {
            $legacy = [Environment]::GetEnvironmentVariable($aliases[$name], 'Process')
            if (![Environment]::GetEnvironmentVariables('Process').Contains($name) -and $legacy) {
                Say "$($aliases[$name]) 已改名为 $name"
                Set-InstallEnv $name $legacy
            }
        }
        $defaults = '@HIFABU_INSTALL_PATHS@' | ConvertFrom-Json
        $userHome = [Environment]::GetEnvironmentVariable('HIFABU_HOME', 'Process')
        if ($null -eq $userHome) { $userHome = $env:USERPROFILE }
        if (!$userHome) { $userHome = (Get-Location).Path }
        $legacyPrefix = Join-Path $env:USERPROFILE $defaults.legacyProgram
        $prefix = if ($env:HIFABU_PREFIX) { $env:HIFABU_PREFIX }
            elseif (Test-Path -LiteralPath $legacyPrefix -PathType Container) { $legacyPrefix }
            else { Join-Path $env:USERPROFILE $defaults.program }
        $prefix = [IO.Path]::GetFullPath($prefix).TrimEnd('\', '/')
        if (!$prefix -or $prefix -eq [IO.Path]::GetPathRoot($prefix).TrimEnd('\', '/')) {
            throw '安装目录不能是磁盘根目录'
        }
        Set-InstallEnv 'HIFABU_HOME' ([IO.Path]::GetFullPath($userHome))
        $bin = Join-Path $prefix 'bin'
        $stage = Join-Path ([IO.Path]::GetTempPath()) ("hifabu-install-" + [Guid]::NewGuid().ToString('N'))
        $null = New-Item -ItemType Directory -Path $stage

        $step = '读取锁定清单'
        $remedy = '请重新下载正式版安装脚本，仍失败请联系发布方'
        $manifest = $manifestText | ConvertFrom-Json
        $versionPattern = '^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$'
        if ($manifest.schema -cne 'hifabu.release/1' -or $manifest.version -cnotmatch $versionPattern -or
            $manifest.commit -cnotmatch '^[0-9a-f]{40}$' -or $manifest.node.version -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') {
            throw '发版清单格式无效'
        }
        if (($env:HIFABU_APP_SHA256 -and $env:HIFABU_APP_SHA256 -cne $manifest.app.sha256) -or
            ($env:HIFABU_APP_COMMIT -and $env:HIFABU_APP_COMMIT -cne $manifest.commit)) {
            throw '程序覆盖设置与锁定清单不符'
        }
        $step = '下载与校验 Node'
        $remedy = '请检查网络、磁盘空间，再运行安装命令'
        $nodeArchive = Join-Path $stage "node-$($manifest.node.version)-win-x64.zip"
        Save-Asset $manifest.node.files.'win32-x64' $nodeArchive "Node $($manifest.node.version)"
        $step = '解压 Node'
        Say '正在解压 Node'
        Expand-Package $nodeArchive (Join-Path $stage 'node-files') $false
        # Node's official ZIP nests node.exe inside node-v<version>-win-x64.
        $nodeExe = Find-Executable (Join-Path $stage 'node-files') 'node'
        $nodeVersion = & $nodeExe -v
        if ($LASTEXITCODE -ne 0 -or $nodeVersion -cne $manifest.node.version) {
            throw '安装包中的 node.exe 版本不符或无法运行'
        }

        $componentFiles = @{}
        foreach ($name in @('biliup', 'lark-cli')) {
            $component = $manifest.components.$name
            if ($component.missing.'win32-x64') {
                Say "$name 在 Windows 上暂不可用，已跳过"
                continue
            }
            # Install biliup on Windows when available. Keep lark-cli opt-in.
            if ($name -eq 'lark-cli' -and !(Test-Path -LiteralPath (Join-Path $bin "$name.exe"))) { continue }
            $step = "下载与校验 $name"
            $archive = Join-Path $stage "$name.zip"
            Save-Asset $component.files.'win32-x64' $archive $name
            $step = "解压 $name"
            Say "正在解压 $name"
            $directory = Join-Path $stage "$name-files"
            Expand-Package $archive $directory $false
            $componentFiles[$name] = Find-Executable $directory $name
        }

        $step = '下载与校验 Hifabu'
        $appArchive = Join-Path $stage 'app.tar.gz'
        Save-Asset $manifest.app $appArchive "Hifabu $($manifest.version)" $env:HIFABU_APP_URL
        $step = '解压 Hifabu'
        Say '正在解压 Hifabu'
        $appStage = Join-Path $stage 'app'
        Expand-Package $appArchive $appStage $true
        $package = Get-Content -LiteralPath (Join-Path $appStage 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($package.version -cne $manifest.version -or
            !(Test-Path -LiteralPath (Join-Path $appStage 'packages/cli/src/hifabu.mjs')) -or
            !(Test-Path -LiteralPath (Join-Path $appStage 'packages/cli/src/vk.mjs'))) {
            throw '程序包版本与锁定清单不符，或缺少 Hifabu CLI'
        }
        [IO.File]::WriteAllText((Join-Path $appStage 'release-manifest.json'), $manifestText + "`n", $utf8)
        $build = @{ commit = $manifest.commit; version = $manifest.version; release = $manifest.version
                    installed_at = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ') }
        $buildText = ($build | ConvertTo-Json) + "`n"
        foreach ($name in $defaults.build, $defaults.legacyBuild) {
            [IO.File]::WriteAllText((Join-Path $appStage $name), $buildText, $utf8)
        }

        $step = '安装程序文件与后台服务'
        $remedy = '请检查安装与服务日志后重新运行'
        $binInputs = @{}
        foreach ($name in $componentFiles.Keys) {
            $binInputs["bin/$name.exe"] = $componentFiles[$name]
        }
        # An older updater rolls back without rewriting this file, and older apps only ship vk.mjs.
        # cmd.exe resumes a batch file by byte offset. "hifabu update" may still be running the
        # previous launcher, whose exit line starts at byte 122 (126 with CRLF), so an exit line
        # has to cover both offsets here. CRLF keeps goto labels reliable.
        $launcher = @'
@echo off
if exist "%~dp0..\app\packages\cli\src\hifabu.mjs" goto current
goto legacy
rem Keep byte 122 on exit......
    exit /b %ERRORLEVEL%
:current
setlocal
set "PATH=%~dp0;%PATH%"
"%~dp0..\node\node.exe" --no-warnings "%~dp0..\app\packages\cli\src\hifabu.mjs" %*
exit /b %ERRORLEVEL%
:legacy
setlocal
set "PATH=%~dp0;%PATH%"
"%~dp0..\node\node.exe" --no-warnings "%~dp0..\app\packages\cli\src\vk.mjs" %*
exit /b %ERRORLEVEL%
'@
        $launcher = $launcher -replace "`r?`n", "`r`n"
        foreach ($name in @('hifabu', 'vk')) {
            $wrapper = Join-Path $stage "$name.cmd"
            [IO.File]::WriteAllText($wrapper, $launcher, [Text.Encoding]::ASCII)
            $binInputs["bin/$name.cmd"] = $wrapper
        }
        # The helper's executable must stay put while it replaces private Node.
        $helperNode = Join-Path $stage 'helper-node.exe'
        [IO.File]::Copy($nodeExe, $helperNode)
        $resultFile = Join-Path $stage 'install-result.json'
        $configFile = Join-Path $stage 'installer-input.json'
        $cancelFile = Join-Path $stage 'install-cancelled'
        $inputData = @{ shellPid = $PID; app = $appStage; node = (Split-Path -Parent $nodeExe)
                        result = $resultFile; bin = $binInputs; cancelFile = $cancelFile }
        [IO.File]::WriteAllText($configFile, ($inputData | ConvertTo-Json -Depth 4), $utf8)
        $helper = Join-Path $stage 'install.mjs'
        $helperCode = @'
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [module, inputs] = process.argv.slice(2);
try {
  const { installPrepared } = await import(pathToFileURL(module));
  await installPrepared(JSON.parse(readFileSync(inputs, "utf8")));
} catch (error) {
  console.error("原因：" + error.message);
  process.exitCode = 1;
}
'@
        [IO.File]::WriteAllText($helper, $helperCode, $utf8)
        $helperExit = Invoke-InstallHelper $helperNode $helper (Join-Path $appStage 'packages/cli/src/service.mjs') $configFile $cancelFile
        if ($helperExit -ne 0) { throw '安装程序或后台服务失败，见上方原因' }
        $resultData = Get-Content -LiteralPath $resultFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $env:Path = "$(Join-Path $resultData.prefix 'bin');$env:Path"
        $address = "http://127.0.0.1:$($resultData.port)"
        if ($env:HIFABU_NO_OPEN -ne '1' -and $env:HIFABU_UPDATE -ne '1') {
            $step = '打开控制台允许页'
            $remedy = '请检查 Windows 的默认浏览器设置后重试'
            Say '正在打开控制台允许页'
            Set-InstallEnv 'HIFABU_CHANGE_ID' $null
            Set-InstallEnv 'HIFABU_INSTALL_HANDOFF' $null
            Set-InstallEnv 'HIFABU_INSTALL_UPDATE_PID' $null
            Start-Process $address
        }
        if ($resultData.old.fromInstall) {
            if ($resultData.old.commit -eq $manifest.commit) {
                Say "已重新安装 $($manifest.version)（数据、配置、凭证和登录保留）"
            } else { Say "已升级 $($resultData.old.version) → $($manifest.version)（数据、配置、凭证和登录保留）" }
        } else { Say "已安装 $($manifest.version)" }
        Say '新开的终端里可以直接用 hifabu；日常管理：hifabu service status | restart | stop | uninstall'
        [Console]::WriteLine("装好了，控制台地址 $address，终端可以关了")
        $success = $true
    } catch {
        $reason = $_.Exception.Message
        [Console]::Error.WriteLine("安装失败 [install_failed]：$step`n原因：$reason`n怎么办：$remedy")
    } finally {
        foreach ($name in $savedEnv.Keys) {
            [Environment]::SetEnvironmentVariable($name, $savedEnv[$name], 'Process')
        }
        if (!$success) { $env:Path = $oldPath }
        if ($stage) {
            try { Remove-Item -LiteralPath $stage -Recurse -Force }
            catch { Write-Warning "请手动清理安装下载目录 $stage：$($_.Exception.Message)" }
        }
        [Console]::OutputEncoding = $oldEncoding
        [Net.ServicePointManager]::SecurityProtocol = $oldTls
    }
    if (!$success) { exit 1 }
}
