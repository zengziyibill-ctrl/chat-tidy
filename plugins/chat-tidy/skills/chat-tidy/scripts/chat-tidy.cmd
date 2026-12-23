@echo off
setlocal EnableExtensions DisableDelayedExpansion
for %%N in (node.exe) do set "TIDY_NODE=%%~$PATH:N"
if defined TIDY_NODE (
    call :check
    if not errorlevel 1 goto run
)
if defined LOCALAPPDATA (
    for /f "delims=" %%D in ('dir /b /ad /o-d "%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node\*" 2^>nul') do (
        set "TIDY_NODE=%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node\%%D\bin\node.exe"
        call :check
        if not errorlevel 1 goto run
    )
)
echo Please install Node.js 20 or newer to run Chat Tidy. 1>&2
exit /b 1

:check
if not exist "%TIDY_NODE%" exit /b 1
"%TIDY_NODE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)" >nul 2>&1
exit /b %errorlevel%

:run
"%TIDY_NODE%" "%~dp0chat-tidy.mjs" %*
exit /b %errorlevel%
