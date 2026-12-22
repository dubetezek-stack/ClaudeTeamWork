@echo off
rem Double-click to install Claude Teamwork in Antigravity IDE (Windows).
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
for %%D in ("%LOCALAPPDATA%\Programs\Antigravity IDE" "%ProgramFiles%\Antigravity IDE") do (
  if exist "%%~D\bin\antigravity-ide.cmd" set "CLI=%%~D\bin\antigravity-ide.cmd"
)
if not defined CLI for /f "delims=" %%P in ('where antigravity-ide.cmd 2^>nul') do set "CLI=%%P"
if not defined CLI (
  echo NOT INSTALLED: Antigravity IDE was not found.
  echo In the editor, press Ctrl+Shift+P, run "Extensions: Install from VSIX..." and pick %VSIX%.
  goto end
)
call "%CLI%" --install-extension "%VSIX%" --force
if errorlevel 1 (
  echo NOT INSTALLED: see the message above.
) else (
  echo INSTALLED. In the editor, press Ctrl+Shift+P and run: Developer: Reload Window
)
:end
pause
