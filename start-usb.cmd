@echo off
cd /d "%~dp0"
echo Starting PhoneDeck in USB-only mode. Nothing on the network can connect.
node server.js --usb
pause
