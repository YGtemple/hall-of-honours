@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul 2>nul
title Hall of Honours - Local Launcher
cd /d "%~dp0"

echo.
echo  ==========================================
echo   Hall of Honours - Local Launcher
echo   Hall of Honour Archive (07)
echo  ==========================================
echo.

where node >nul 2>nul
if errorlevel 1 goto NO_NODE

set "PORT=5173"

rem Fixed origin: always use http://127.0.0.1:5173/ so the browser keeps
rem the same localStorage / IndexedDB data. Never auto-switch to 5174+.
netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul 2>nul
if not errorlevel 1 goto PORT_IN_USE

echo  [1/2] Starting local server on http://127.0.0.1:%PORT%/
echo        Listening on 127.0.0.1 only (loopback, not exposed to LAN).
echo.
echo  [2/2] Your browser should open automatically.
echo        If it does not, open this address manually:
echo            http://127.0.0.1:%PORT%/
echo.
echo  --------------------------------------------------
echo   Keep this window open while using the app.
echo   To stop: close this window (recommended), or press
echo   Ctrl+C and answer N if prompted to stop the batch.
echo  --------------------------------------------------
echo.

rem Run the server in the foreground. Closing this console window ends
rem the console process tree, so this node server cannot be left behind.
node "%~dp0serve.js" %PORT% --open

echo.
echo  The server has stopped. Press any key to close this window...
pause >nul
exit /b 0

:PORT_IN_USE
echo  [INFO] Port %PORT% is already in use.
echo.
echo   If the Hall of Honours server is already running, open:
echo       http://127.0.0.1:%PORT%/
echo   Do not switch ports: a different port is a different browser
echo   origin, so existing data would appear to be lost.
echo.
echo   If another program is using the port, close it, then run
echo   this file again.
echo.
pause
exit /b 1

:NO_NODE
echo  [ERROR] Node.js was not found on this computer.
echo.
echo  This app needs a tiny local static server so that attachments
echo  (stored in IndexedDB) can be saved reliably.
echo.
echo    Option 1  Install Node.js from https://nodejs.org then run this file again.
echo              (Recommended - full attachment preview and download.)
echo.
echo    Option 2  Double-click index.html directly.
echo              Text data still works, but attachments may only keep
echo              metadata (name / type / size), not the original file.
echo.
pause
exit /b 1
