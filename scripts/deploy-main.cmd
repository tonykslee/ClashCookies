@echo off
setlocal
set "DEPLOY_MAIN_REPO=%~dp0.."
for %%I in ("%DEPLOY_MAIN_REPO%") do set "DEPLOY_MAIN_REPO=%%~fI"
set "DEPLOY_MAIN_PYTHON=py -3"
py -3 --version >nul 2>nul
if errorlevel 1 (
  where python >nul 2>nul
  if errorlevel 1 (
    echo [deploy-main] Python 3 ^(py -3 or python^) is required. 1>&2
    exit /b 2
  )
  set "DEPLOY_MAIN_PYTHON=python"
)
%DEPLOY_MAIN_PYTHON% "%DEPLOY_MAIN_REPO%\scripts\deploy_main.py" --repository-root "%DEPLOY_MAIN_REPO%" %*
exit /b %ERRORLEVEL%
