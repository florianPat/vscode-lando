@echo off
REM Lando PHP Wrapper Script (Windows)
REM This script redirects PHP calls to a Lando Docker container
REM Environment variables:
REM   VSCODE_LANDO_PHP_CONTAINER - The Docker container name
REM   VSCODE_LANDO_EXEC_CWD - The working directory inside the container
REM   VSCODE_LANDO_PATH_MAP - Optional host-to-container mappings, "local|remote;local|remote";
REM                           when set, php-paths.ps1 translates host paths in the arguments
REM   VSCODE_LANDO_EXEC_USER - Optional user to run PHP as

setlocal enabledelayedexpansion

REM Check if required environment variables are set
if "%VSCODE_LANDO_PHP_CONTAINER%"=="" (
    echo Error: VSCODE_LANDO_PHP_CONTAINER environment variable is not set >&2
    exit /b 1
)

if "%VSCODE_LANDO_EXEC_CWD%"=="" (
    echo Error: VSCODE_LANDO_EXEC_CWD environment variable is not set >&2
    exit /b 1
)

REM "defined" avoids expanding the map, whose "|" would be read as a pipe.
if defined VSCODE_LANDO_PATH_MAP (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0php-paths.ps1" %*
    exit /b !ERRORLEVEL!
)

set "USER_ARGS="
if defined VSCODE_LANDO_EXEC_USER set "USER_ARGS=-u %VSCODE_LANDO_EXEC_USER%"

REM Execute PHP in the Lando container using docker exec with workdir flag
REM This avoids shell quoting issues by letting docker handle the working directory
docker exec -i -w "%VSCODE_LANDO_EXEC_CWD%" %USER_ARGS% "%VSCODE_LANDO_PHP_CONTAINER%" php %*
