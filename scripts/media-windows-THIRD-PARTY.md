# RefractPlayer media runtime notices

RefractPlayer uses FFmpeg and FFprobe as separate executables. This distribution uses the shared LGPL build of FFmpeg from FFmpeg-Builds, with the corresponding FFmpeg DLLs. See `licenses/FFmpeg-LICENSE.txt` for the upstream notice and `media-windows-x64.json` for the exact build.

CPython is distributed under the Python Software Foundation license and includes third-party notices in `python/LICENSE.txt`. The embeddable distribution includes the Microsoft Visual C++ runtime DLLs. Deno is MIT licensed. See `licenses/deno-LICENSE.md` and the Deno release's third-party notices.

The exact Python wheel inventory and SHA-256 digests are in `media-windows-x64.lock.txt`. Package notices and metadata are retained under `python/packages`, including the wheel `*.dist-info` directories. spotDL is MIT licensed. yt-dlp is distributed under the Unlicense, and yt-dlp-ejs includes Unlicense, MIT and ISC terms. The wheel set also contains GPL packages, including Mutagen, pykakasi and Unidecode, and MPL-2.0 certifi.

The distributor must make the applicable corresponding source available from the installer download location. The RefractPlayer release instructions specify what to provide with the installer.
