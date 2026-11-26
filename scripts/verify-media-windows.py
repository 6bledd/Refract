import importlib.metadata
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

import requests
import yt_dlp_ejs
from mutagen import File
from spotdl.types.playlist import Playlist
from spotdl.utils.config import create_settings
from spotdl.utils.search import get_simple_songs
from spotdl.utils.spotify import SpotifyClient
from yt_dlp import YoutubeDL


runtime = Path(sys.argv[1]).resolve()
assert Path(sys.executable).resolve() == runtime / "python" / "python.exe"
assert all(Path(entry).is_relative_to(runtime) for entry in sys.path)
assert sys.flags.isolated and sys.flags.no_user_site
assert importlib.util.find_spec("pip") is None
assert Path(requests.certs.where()).is_file()

bin_dir = runtime / "bin"
os.environ["PATH"] = str(bin_dir)
os.environ["DENO_NO_UPDATE_CHECK"] = "1"
os.environ["YTDLP_NO_PLUGINS"] = "1"
assert Path(shutil.which("deno")).resolve() == bin_dir / "deno.exe"
subprocess.run([sys.executable, "-I", "-B", "-m", "yt_dlp", "--ignore-config", "--version"],
               check=True)

with tempfile.TemporaryDirectory(prefix="Refract media test ") as directory:
    os.environ["USERPROFILE"] = directory
    os.environ["DENO_DIR"] = str(Path(directory) / "deno-cache")
    with YoutubeDL({"quiet": True}) as ytdl:
        assert ytdl._js_runtimes["deno"].info is not None
    subprocess.run([bin_dir / "deno.exe", "eval", "console.log(1 + 1)"], check=True)
    subprocess.run([sys.executable, "-I", "-B", "-m", "spotdl", "--help"], check=True,
                   stdout=subprocess.DEVNULL)
    for extension, encoder in (("mp3", "libmp3lame"), ("m4a", "aac")):
        path = Path(directory) / f"audio.{extension}"
        subprocess.run([
            bin_dir / "ffmpeg.exe", "-v", "error", "-f", "lavfi",
            "-i", "sine=frequency=440:duration=0.2", "-c:a", encoder, path,
        ], check=True)
        subprocess.run([
            bin_dir / "ffprobe.exe", "-v", "error", "-show_entries",
            "stream=codec_name", path,
        ], check=True)
        assert File(path).info.length > 0

for package in ("spotdl", "yt-dlp", "yt-dlp-ejs", "mutagen", "requests"):
    print(package, importlib.metadata.version(package))
