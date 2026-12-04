@echo off
setlocal
set "DEPLOY_PROD_REPO=%~dp0.."
for %%I in ("%DEPLOY_PROD_REPO%") do set "DEPLOY_PROD_REPO=%%~fI"
set "DEPLOY_PROD_PYTHON=py -3"
py -3 --version >nul 2>nul
if errorlevel 1 (
  where python >nul 2>nul
  if errorlevel 1 (
    echo [deploy-prod] Python 3 ^(py -3 or python^) is required. 1>&2
    exit /b 2
  )
  set "DEPLOY_PROD_PYTHON=python"
)
%DEPLOY_PROD_PYTHON% "%DEPLOY_PROD_REPO%\scripts\deploy_prod.py" --repository-root "%DEPLOY_PROD_REPO%" %*
exit /b %ERRORLEVEL%
