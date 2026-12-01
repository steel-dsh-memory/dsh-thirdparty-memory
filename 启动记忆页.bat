@echo off
chcp 65001 >nul
rem 启动「记忆」页面。
rem 走可携带的 start-memory-page.vbs（纯 ASCII、运行时推导路径），静默不弹框；
rem 页面地址由 VBS 调用 server.js --print-url 从环境变量/cordis.patch.yml 解析。
start "" wscript.exe "%~dp0start-memory-page.vbs"
exit /b 0