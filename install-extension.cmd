@echo off
rem Double-click to install Claude Teamwork in Antigravity IDE (Windows), or in Visual
rem Studio Code when Antigravity is not there. To choose VS Code, pass --vscode.
rem Keep claude-teamwork.vsix next to this file.
setlocal
cd /d "%~dp0"
set "VSIX=claude-teamwork.vsix"
if not exist "%VSIX%" set "VSIX=release\claude-teamwork.vsix"
if not exist "%VSIX%" (
  echo NOT INSTALLED: claude-teamwork.vsix is missing. Keep it next to this installer.
  goto end
)
set "CLI="
if /i "%~1"=="--vscode" goto vscode
if not "%~1"=="" (
  echo NOT INSTALLED: unknown option %1. The only option is --vscode.
  goto end
)
set "EDITOR_NAME=Antigravity IDE"
for %%D in ("%LOCALAPPDATA%\Programs\Antigravity IDE" "%ProgramFiles%\Antigravity IDE") do (
  if exist "%%~D\bin\antigravity-ide.cmd" set "CLI=%%~D\bin\antigravity-ide.cmd"
)
if not defined CLI for /f "delims=" %%P in ('where antigravity-ide.cmd 2^>nul') do set "CLI=%%P"
if defined CLI goto install
:vscode
set "EDITOR_NAME=Visual Studio Code"
for %%D in ("%LOCALAPPDATA%\Programs\Microsoft VS Code" "%ProgramFiles%\Microsoft VS Code") do (
  if not defined CLI if exist "%%~D\bin\code.cmd" set "CLI=%%~D\bin\code.cmd"
)
if not defined CLI for /f "delims=" %%P in ('where code.cmd 2^>nul') do if not defined CLI set "CLI=%%P"
if not defined CLI (
  if /i "%~1"=="--vscode" (
    echo NOT INSTALLED: Visual Studio Code was not found.
  ) else (
    echo NOT INSTALLED: neither Antigravity IDE nor Visual Studio Code was found.
  )
  echo In the editor, press Ctrl+Shift+P, run "Extensions: Install from VSIX..." and pick %VSIX%.
  goto end
)
:install
echo Installing in %EDITOR_NAME%.
call "%CLI%" --install-extension "%VSIX%" --force
if errorlevel 1 (
  echo NOT INSTALLED: see the message above.
) else (
  echo INSTALLED. In %EDITOR_NAME%, press Ctrl+Shift+P and run: Developer: Reload Window
)
:end
pause
