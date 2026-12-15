@echo off
setlocal
set "CSC=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo [build-game-process-helper] csc.exe not found: %CSC%
  exit /b 1
)
set "SRC=%~dp0..\resources\binaries\GameProcessHelper.cs"
set "OUT=%~dp0..\resources\binaries\GameProcessHelper.exe"
"%CSC%" /nologo /codepage:65001 /optimize+ /target:exe /out:"%OUT%" "%SRC%"
exit /b %errorlevel%
