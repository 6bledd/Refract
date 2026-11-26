# RefractPlayer

RefractPlayer can import local audio, look up Spotify metadata, and download and convert audio from supported sources using spotDL and yt-dlp.

## Refract Island

Refract Island is an optional Windows panel that gives quick access to the player and desktop tools. In RefractPlayer, open **Settings → Refract Island** and enable it. Move the pointer to the configured area of the top screen edge to reveal the panel. You can pin it open or dismiss it using its controls. The optional **Ctrl + Alt + I** shortcut can also reveal or dismiss it.

The Island has configurable Home, Applications, Music, Audio, Productivity and System sections:

- Control RefractPlayer playback, seek, view lyrics and artwork, and optionally show a music visualiser.
- Search Start menu applications, open running applications and pin shortcuts.
- Adjust system and application audio, and open Windows sound settings.
- Keep a short text or link in the note field, use screenshot and colour-picker tools, and optionally enable clipboard history.
- View system information and open common Windows settings.
- Connect to an OBS Studio WebSocket server from Productivity to view recording status and control recording and the replay buffer. Enable the WebSocket server in OBS and enter its password in the Island when required. The password is not stored by RefractPlayer.

The Island settings let you choose a monitor and trigger area, adjust reveal and hide delays, choose which modules appear and their order, and customise the panel's size, opacity, corner radius, accent colour and animation duration. You can also choose whether it appears over maximised or fullscreen applications. The note is saved locally; clipboard history is opt-in and kept only while the feature is enabled.

## Windows distribution

The Windows x64 installer includes a private Python runtime, spotDL, yt-dlp and its JavaScript challenge scripts, Deno, FFmpeg and FFprobe. Users need an internet connection for online services. Tauri's WebView2 bootstrapper also needs a connection on machines without WebView2.

On a Windows x64 build machine with the Tauri prerequisites, run:

```powershell
npm ci
npm run tauri build -- --target x86_64-pc-windows-msvc
```

The Windows Tauri build hook smoke-tests newly staged runtimes offline before compiling the application and reuses the staged runtime when its build inputs are unchanged. CPython, the build-only pip wheel, FFmpeg, and Deno are checked against `scripts/media-windows-x64.json`. The wheel lock pins the full transitive graph, including native Windows wheels, `requests` for Spotify redirects, `mutagen` for tags and cover art, and `yt-dlp-ejs` for YouTube. Wheels are installed into the staged interpreter's private `packages` directory. Its `python313._pth` explicitly includes that directory and disables system and user site packages. Downloads happen on the build machine. The installed application invokes its bundled executables by absolute path and uses its bundled media directory for child process discovery.

To refresh the wheel lock, resolve `spotdl`, `yt-dlp[default]`, `requests`, and `mutagen` with the selected x64 CPython on Windows using pip's `install --dry-run --ignore-installed --only-binary=:all: --report`. Review the resulting versions, wheel URLs, SHA-256 values, license metadata and native dependencies before updating the lock. A Python minor or architecture change requires a new wheel lock.

## Clean Windows release verification

1. Start from a clean Windows 10 or 11 x64 VM snapshot with a standard user and no Python, pip, media tools, or RefractPlayer. Install the generated NSIS installer and MSI on separate snapshots. Test an account or install path with spaces and non-ASCII characters.
2. Confirm the installed `media-runtime` contains `python/python.exe`, `python/packages`, `bin/deno.exe`, `bin/ffmpeg.exe`, `bin/ffprobe.exe` and the notices. Run the offline smoke test with the installed interpreter and a copy of the verification script. This checks isolated imports, executables, both audio encoders, FFprobe, and metadata reads.

   ```powershell
   $runtime = 'C:\path\to\RefractPlayer\media-runtime'
   & "$runtime\python\python.exe" -I -B -X utf8 .\scripts\verify-media-windows.py $runtime
   ```

3. Search Spotify, YouTube and SoundCloud. Open Spotify track, album and playlist links. For known accessible test tracks, download from each provider, test MP3 and M4A, check artwork, title and duration, and play and seek the files. Relaunch RefractPlayer and verify the downloads still play from the local library.
4. Check the process tree during downloads. Python, FFmpeg, FFprobe and Deno should launch from the installed runtime. No package manager or runtime installer should launch.

## Redistribution before publishing

- Keep the runtime's `THIRD-PARTY.md`, license files and wheel metadata with the installer. Review the license texts of the exact locked versions and any native libraries inside their wheels. Verify the redistribution terms for the Visual C++ runtime DLLs carried by the CPython package. [Microsoft redistribution terms](https://learn.microsoft.com/cpp/windows/redistributing-visual-cpp-files)
- Publish the complete corresponding source and build instructions for the exact shared FFmpeg build alongside the installer. Include the FFmpeg revision and the build recipes, patches and sources for incorporated libraries as required. Use the archive and build tag in the manifest and capture the configure flags with `ffmpeg -buildconf`. Put the relevant license and source links on the download page. [FFmpeg licensing guidance](https://ffmpeg.org/legal.html)
- Cover the GPL and MPL wheel obligations, including Mutagen, pykakasi, Unidecode, SpotAPI and certifi. Supply the exact corresponding sources and retain notices as required. Review the scope of the GPL obligations for the combination of Python packages before distributing. SpotAPI 1.2.8 carries the GPLv3 text in its wheel's `dist-info/licenses` directory. Include Deno's applicable third-party notices for the pinned binary. [SpotAPI upstream](https://github.com/Aran404/SpotAPI)
- Complete the clean-VM checks and the license and source review before publishing. Online features also depend on provider availability, region, rate limits, and extractor compatibility. Spotify supplies metadata while spotDL locates the audio on another provider. YouTube may still require additional account or token configuration for some media. [yt-dlp JavaScript support](https://github.com/yt-dlp/yt-dlp/wiki/EJS)

## Development

Run Tauri dev mode from the repository root, the directory containing
`package.json`, `index.html`, and `src-tauri/`.

```sh
npm run tauri -- dev
```

On Windows PowerShell, `npm.cmd run tauri -- dev` is equivalent. Run
`npm install` first if this checkout has no Node dependencies.

Tauri starts Vite on port 1420 and loads the working tree's `index.html`,
`src/main.ts`, and `src/styles.css`. Frontend edits reload through Vite.
This command runs a debug build and leaves installer artifacts alone.

For Windows media features, run `npm run media:windows` before starting dev
mode if `src-tauri/.media-runtime-build` is missing its tools or the runtime pins
have changed. This stages the pinned Python, FFmpeg, FFprobe, Deno, and Python
packages locally. The debug app uses its copied runtime resources or the
staged runtime in the working tree. The Windows release uses its packaged
resources. No global Python setup or PATH changes are needed on Windows.

For development on other platforms, install the Python packages into the
interpreter selected by `REFRACT_PYTHON` or `PATH`. FFmpeg can be selected with
`REFRACT_FFMPEG`. Install a yt-dlp-supported JavaScript runtime for YouTube.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)
