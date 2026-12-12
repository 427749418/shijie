[CmdletBinding()]
param(
    [string]$SdkRoot = $env:ANDROID_HOME,
    [string]$JdkRoot = $env:JAVA_HOME,
    [ValidateSet('36.0.0','35.0.0')][string]$BuildTools = '36.0.0',
    [switch]$DebugBuild,
    [ValidateSet('/','/study/')][string]$DebugBasePath = '/'
)
$ErrorActionPreference='Stop'
$bt = Join-Path $SdkRoot "build-tools\$BuildTools"
$android = Join-Path $SdkRoot 'platforms\android-35\android.jar'
$originalJava = $env:JAVA_HOME
$originalPath = $env:PATH
$oldPassword = $env:SHIJIE_SIGNING_PASSWORD
function Invoke-StudySdk {
    param([string]$Program,[string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "SDK failed ($LASTEXITCODE): $Program" }
}
Push-Location -LiteralPath $PSScriptRoot
try {
    $env:JAVA_HOME=$JdkRoot
    $env:PATH=(Join-Path $JdkRoot 'bin')+';'+$env:PATH
    foreach ($path in @($android,"$bt\aapt2.exe","$bt\d8.bat","$bt\zipalign.exe","$bt\apksigner.bat","$JdkRoot\bin\javac.exe","$JdkRoot\bin\keytool.exe","$JdkRoot\bin\jar.exe",'..\assets\icon-512.png')) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing build input: $path" }
    }
    $kind=if ($DebugBuild) {'debug'} else {'release'}
    $releaseVersion=([xml](Get-Content -LiteralPath 'AndroidManifest.xml' -Raw -Encoding utf8)).manifest.versionName
    if ($releaseVersion -notmatch '^\d+(?:\.\d+){1,2}$') { throw 'Invalid release version.' }
    $name=if ($DebugBuild) {'Shijie-debug.apk'} else {"Shijie-$releaseVersion.apk"}
    $stage='build\'+$kind+'-'+[guid]::NewGuid().ToString('N').Substring(0,12)
    $utf8=New-Object System.Text.UTF8Encoding($false)
    [void](New-Item -ItemType Directory -Path $stage)
    foreach ($sub in @('gen','classes','dex','res\values','res\drawable','res\xml','res\mipmap-xxxhdpi')) {
        [void](New-Item -ItemType Directory -Path (Join-Path $stage $sub))
    }
    foreach ($sub in @('.signing','dist')) {
        if (!(Test-Path -LiteralPath $sub)) { [void](New-Item -ItemType Directory -Path $sub) }
    }
    Copy-Item -LiteralPath '..\assets\icon-512.png' -Destination "$stage\res\mipmap-xxxhdpi\ic_launcher.png"
    Copy-Item -LiteralPath 'res\values\styles.xml' -Destination "$stage\res\values\styles.xml"
    Copy-Item -LiteralPath 'res\drawable\ic_review.xml' -Destination "$stage\res\drawable\ic_review.xml"
    $manifest = Get-Content -LiteralPath 'AndroidManifest.xml' -Raw -Encoding utf8
    $origin = $env:SHIJIE_ORIGIN
    if (!$DebugBuild -and $origin -notmatch '^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$') { throw 'Set SHIJIE_ORIGIN to an HTTPS origin without trailing slash.' }
    $base = '/study/'
    if ($DebugBuild) {
        $manifest = $manifest.Replace('package="com.study.shijie"','package="com.study.shijie.debug"').Replace('android:label="拾阶"','android:label="拾阶测试"').Replace('android:usesCleartextTraffic="false"','android:usesCleartextTraffic="true" android:debuggable="true" android:networkSecurityConfig="@xml/debug_network"')
        $network='<network-security-config><base-config cleartextTrafficPermitted="false"/><domain-config cleartextTrafficPermitted="true"><domain>127.0.0.1</domain></domain-config></network-security-config>'
        [IO.File]::WriteAllText("$PSScriptRoot\$stage\res\xml\debug_network.xml",$network,$utf8)
        $origin = 'http://127.0.0.1:18791'
        $base = $DebugBasePath
    }
    [IO.File]::WriteAllText("$PSScriptRoot\$stage\AndroidManifest.xml",$manifest,$utf8)
    $site='package com.study.shijie; final class Site { static final String ORIGIN="'+$origin+'", BASE="'+$base+'", VERSION="'+$releaseVersion+'"; }'
    [IO.File]::WriteAllText("$PSScriptRoot\$stage\gen\Site.java",$site,$utf8)

    Invoke-StudySdk "$bt\aapt2.exe" @('compile','--no-crunch','--dir',"$stage\res",'-o',"$stage\res.zip")
    Invoke-StudySdk "$bt\aapt2.exe" @('link','-o',"$stage\base.apk",'-I',$android,'--manifest',"$stage\AndroidManifest.xml",'-R',"$stage\res.zip",'--auto-add-overlay','--min-sdk-version','26','--target-sdk-version','35','--java',"$stage\gen",'--custom-package','com.study.shijie')
    $sources = Get-ChildItem -LiteralPath 'src\com\study\shijie' -File -Filter '*.java' | ForEach-Object { Resolve-Path -LiteralPath $_.FullName -Relative }
    Invoke-StudySdk "$JdkRoot\bin\javac.exe" (@('-encoding','UTF-8','-source','8','-target','8','-Xlint:-options','-classpath',$android,'-d',"$stage\classes","$stage\gen\Site.java","$stage\gen\com\study\shijie\R.java") + @($sources))
    $classes=@(Get-ChildItem -Path "$stage\classes" -Filter '*.class' -Recurse | ForEach-Object { Resolve-Path -Relative $_.FullName })
    Invoke-StudySdk "$bt\d8.bat" (@('--release','--min-api','26','--lib',$android,'--output',"$stage\dex")+$classes)
    Invoke-StudySdk "$JdkRoot\bin\jar.exe" @('uf',"$stage\base.apk",'-C',"$stage\dex",'classes.dex')
    Invoke-StudySdk "$bt\zipalign.exe" @('-f','4',"$stage\base.apk","$stage\aligned.apk")

    $key=".signing\$kind.p12"
    $password=".signing\$kind.dpapi"
    if ((Test-Path -LiteralPath $key) -ne (Test-Path -LiteralPath $password)) {
        throw 'Incomplete signing key pair. Restore the original key and DPAPI file before rebuilding.'
    }
    if (!(Test-Path -LiteralPath $key)) {
        $buffer = New-Object byte[] 36
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($buffer) } finally { $rng.Dispose() }
        $env:SHIJIE_SIGNING_PASSWORD=[Convert]::ToBase64String($buffer)
        ConvertTo-SecureString -String $env:SHIJIE_SIGNING_PASSWORD -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -LiteralPath $password -Encoding ascii
        Invoke-StudySdk "$JdkRoot\bin\keytool.exe" @('-genkeypair','-alias','shijie','-keystore',$key,'-storetype','PKCS12','-storepass:env','SHIJIE_SIGNING_PASSWORD','-keyalg','RSA','-keysize','3072','-validity','10000','-dname',"CN=Shijie $kind, O=Shijie, C=CN")
    } else {
        $unsealed=ConvertTo-SecureString -String (Get-Content -LiteralPath $password -Raw).Trim()
        $env:SHIJIE_SIGNING_PASSWORD=([System.Management.Automation.PSCredential]::new('sign',$unsealed)).GetNetworkCredential().Password
    }
    Invoke-StudySdk "$bt\apksigner.bat" @('sign','--ks',$key,'--ks-key-alias','shijie','--ks-pass','env:SHIJIE_SIGNING_PASSWORD','--out',"$stage\$name","$stage\aligned.apk")
    $env:SHIJIE_SIGNING_PASSWORD=$oldPassword
    Invoke-StudySdk "$bt\apksigner.bat" @('verify','--print-certs',"$stage\$name")
    Copy-Item -LiteralPath "$stage\$name" -Destination "dist\$name" -Force
    Write-Output ("Built "+(Get-Item -LiteralPath "dist\$name").FullName)
    Write-Output ("URL: "+$origin+$base)
    Write-Output ("SHA256: "+(Get-FileHash -Algorithm SHA256 -LiteralPath "dist\$name").Hash)
} finally {
    $env:SHIJIE_SIGNING_PASSWORD=$oldPassword
    $env:JAVA_HOME=$originalJava
    $env:PATH=$originalPath
    Pop-Location
}
