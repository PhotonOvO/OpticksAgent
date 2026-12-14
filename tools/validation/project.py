"""Mandatory full default-target build. Only external dependency sources may be reused."""
import os
from pathlib import Path
import shutil
import sys


def project_case():
    cmake = os.environ.get("MGIP_CMAKE", "cmake")
    build = "{out}/build"
    config = "Release" if sys.platform == "darwin" else "Debug"
    configure = [cmake, "-S", "{root}", "-B", build, "-G", "Ninja",
                 "-DCMAKE_BUILD_TYPE=" + config, "-DBUILD_TESTING=OFF", "-DUSE_SLANG=ON",
                 "-DDEMO_RHI_CONTRACT_ONLY=OFF", "-DDEMO_EDITOR_CORE_ONLY=OFF",
                 "-DDEMO_SKIP_BOUNDARY_CHECK=OFF"]
    cache = os.environ.get("MGIP_DEPENDENCY_CACHE")
    if sys.platform == "darwin":
        configure += ["-DCMAKE_OSX_DEPLOYMENT_TARGET=26.0", "-DDEMO_ENABLE_METAL4=ON",
                      "-DDEMO_ENABLE_VULKAN=OFF"]
        default = Path(__file__).resolve().parents[2] / "build-macos-xcode26"
        if not cache and (default / "_deps").is_dir():
            cache = str(default)
    if cache:
        configure.append("-DFETCHCONTENT_FULLY_DISCONNECTED=ON")
    case = dict(requires=["CMakeLists.txt"], timeout=3600,
                steps=[configure, [cmake, "--build", build, "--config", config, "--parallel",
                                   str(min(8, os.cpu_count() or 2)), "--target", "all"]],
                outputs=["build/CMakeCache.txt", "build/Demo.exe" if os.name == "nt" else "build/Demo"])
    if cache:
        case["dependency_cache"] = str(Path(cache).resolve())
    return case


def seed(cache, build):
    # Never copy the existing CMakeCache, generated project, libraries, objects or Demo.
    src = Path(cache)
    sources = [p for p in (src / "_deps").iterdir()
               if p.is_dir() and (p.name.endswith("-src") or p.name.startswith("Slang-"))]
    if not sources:
        raise ValueError("empty dependency cache")
    (build / "_deps").mkdir(parents=True)
    for source in sources:
        shutil.copytree(source, build / "_deps" / source.name, symlinks=True)
    shutil.copyfile(src / "stb_image.h", build / "stb_image.h")


def build_inventory(root, output):
    """Fingerprint only completed builds. Include offline shader products even when embedded."""
    from tools.validation.cli import digest

    build = output / "build"
    cache = {}
    for line in (build / "CMakeCache.txt").read_text(encoding="utf8").splitlines():
        if line and not line.startswith(("#", "//")) and "=" in line:
            field, value = line.split("=", 1)
            cache[field.split(":")[0]] = value
    if (Path(cache.get("CMAKE_HOME_DIRECTORY", "")).resolve() != root.resolve()
            or cache.get("CMAKE_GENERATOR") != "Ninja"
            or cache.get("USE_SLANG") != "ON"):
        raise ValueError("unexpected project configuration or source directory")
    keys = ("CMAKE_HOME_DIRECTORY", "CMAKE_GENERATOR", "CMAKE_BUILD_TYPE", "CMAKE_CXX_COMPILER",
            "CMAKE_MAKE_PROGRAM", "CMAKE_OSX_SYSROOT", "CMAKE_OSX_DEPLOYMENT_TARGET",
            "DEMO_ENABLE_METAL4", "DEMO_ENABLE_VULKAN", "DEMO_ENABLE_D3D12", "Slang_VERSION",
            "DEMO_METAL_TOOLCHAIN_IDENTIFIER", "BUILD_TESTING", "USE_SLANG")
    shaders = {}
    for path in sorted((build / "_autogen").rglob("*")):
        if path.suffix not in {".metallib", ".spv", ".dxil", ".h"}:
            continue
        if path.resolve() != path or not path.is_file() or not path.stat().st_size:
            raise ValueError("invalid shader product: " + str(path))
        shaders[path.relative_to(output).as_posix()] = digest(path)
    if not shaders or (cache.get("DEMO_ENABLE_METAL4") == "ON"
                       and "build/_autogen/MetalBuiltins.metallib" not in shaders):
        raise ValueError("missing generated shader products")
    return {k: cache[k] for k in keys if k in cache}, shaders
