@echo off
chcp 65001 >nul
title Instalar mejoras Demo Day - Monitor de Precios
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo No encontre Node.js. Instalalo desde https://nodejs.org ^(version LTS^) y volve a abrir este archivo.
  pause
  exit /b 1
)

if not exist "claves.local.env" (
  copy /y "claves.ejemplo.env" "claves.local.env" >nul
  echo.
  echo  Se abrio el archivo de claves en el Bloc de notas.
  echo  Pega tu N8N_API_KEY ^(y las de voz si las tenes^), GUARDA y CERRA el Bloc de notas.
  echo.
  notepad "claves.local.env"
)

node instalar.mjs %*
echo.
pause
