fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("PROFILE").as_deref() == Ok("release")
    {
        assert_eq!(
            std::env::var("CARGO_CFG_TARGET_ARCH").as_deref(),
            Ok("x86_64"),
            "The bundled Windows media runtime requires an x64 target.",
        );
        for resource in [
            "python/python.exe",
            "python/python313._pth",
            "python/packages/spotdl/__init__.py",
            "python/packages/yt_dlp/__init__.py",
            "python/packages/yt_dlp_ejs/__init__.py",
            "bin/ffmpeg.exe",
            "bin/ffprobe.exe",
            "bin/deno.exe",
        ] {
            let path = std::path::Path::new(".media-runtime-build").join(resource);
            println!("cargo:rerun-if-changed={}", path.display());
            assert!(
                path.is_file(),
                "Missing {}. Run npm run media:windows before compiling a Windows release.",
                path.display(),
            );
        }
    }
    tauri_build::build()
}
