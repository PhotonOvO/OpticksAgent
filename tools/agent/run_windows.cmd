@echo off
rem Unattended orchestrator launcher for the Windows worker.
rem
rem The orchestrator's mandatory build.project step needs an MSVC toolchain, so the
rem orchestrator must run inside a Developer Command Prompt environment. This wrapper
rem sets that environment, pins the dependency cache used to seed each attempt's build
rem directory, and forwards every argument to tools.agent.orchestrator.
rem
rem Usage:
rem   tools\agent\run_windows.cmd plan --plan roadmap\agent\phase1.json --policy validation\policies\windows.json --state F:\Temp\mgif-agent\p1-001
rem   tools\agent\run_windows.cmd run  --plan roadmap\agent\phase1.json --policy validation\policies\windows.json --state F:\Temp\mgif-agent\p1-001
rem
rem Overridable environment:
rem   MGIF_TOOLCHAIN_SETUP   - batch file that initialises the toolchain (default: VS 2022 VsDevCmd)
rem   MGIP_PYTHON            - Python interpreter (default: python from PATH)
rem   MGIP_DEPENDENCY_CACHE  - dependency cache root containing _deps and stb_image.h
setlocal EnableExtensions

if defined MGIF_TOOLCHAIN_SETUP (
  call "%MGIF_TOOLCHAIN_SETUP%"
) else (
  call "C:\Program Files\Microsoft Visual Studio\2022\Community\Common7\Tools\VsDevCmd.bat" -arch=x64 -host_arch=x64
)
if errorlevel 1 exit /b %errorlevel%
if /i not "%VSCMD_ARG_TGT_ARCH%"=="x64" (
  echo ERROR: toolchain target architecture must be x64; got "%VSCMD_ARG_TGT_ARCH%".
  exit /b 1
)

if not defined MGIP_PYTHON set "MGIP_PYTHON=python"
if not defined MGIP_DEPENDENCY_CACHE set "MGIP_DEPENDENCY_CACHE=G:\Temp\mgif-deps\cache"
rem The candidate worktree has no initialized resources submodule, so checks that need
rem the fixed scene profile stage it from the owner checkout instead.
if not defined MGIP_RESOURCES set "MGIP_RESOURCES=%~dp0..\..\resources"
if not exist "%MGIP_DEPENDENCY_CACHE%\stb_image.h" (
  echo ERROR: MGIP_DEPENDENCY_CACHE has no stb_image.h: "%MGIP_DEPENDENCY_CACHE%".
  exit /b 1
)

pushd "%~dp0..\.." || exit /b 1
"%MGIP_PYTHON%" -B -m tools.agent.orchestrator %*
set "MGIF_RESULT=%errorlevel%"
popd
exit /b %MGIF_RESULT%
