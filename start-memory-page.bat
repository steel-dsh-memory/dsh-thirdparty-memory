@echo off
rem Start the dsh-thirdparty-memory page without a console window.
rem The VBS launcher resolves pageHost/pagePort from env or cordis.patch.yml.
start "" wscript.exe "%~dp0start-memory-page.vbs"
exit /b 0