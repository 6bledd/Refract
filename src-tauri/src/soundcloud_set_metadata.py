"""Preserve SoundCloud set metadata while yt-dlp extracts entries in flat mode."""
import json
import sys
from time import monotonic

from yt_dlp import YoutubeDL
from yt_dlp.extractor.soundcloud import SoundcloudSetIE as BaseSoundcloudSetIE
from yt_dlp.utils import ExtractorError


class SoundcloudSetIE(BaseSoundcloudSetIE):
    def _extract_set(self, playlist, token=None):
        tracks = {str(track["id"]): track for track in (playlist.get("tracks") or [])
                  if isinstance(track, dict) and track.get("id")}
        missing = [key for key, track in tracks.items() if not track.get("title")]
        deadline = monotonic() + 8
        for offset in range(0, len(missing), 50):
            if monotonic() >= deadline:
                break
            ids = missing[offset:offset + 50]
            query = {"ids": ",".join(ids), "playlistId": str(playlist["id"])}
            if token:
                query["playlistSecretToken"] = token
            try:
                batch = self._call_api(
                    self._API_V2_BASE + "tracks", str(playlist["id"]),
                    "Reading set track metadata", query=query, headers=self._HEADERS, fatal=False,
                )
            except ExtractorError as error:
                self.report_warning(str(error))
                break
            if not isinstance(batch, list):
                break
            for track in batch:
                if not isinstance(track, dict):
                    continue
                key = str(track.get("id"))
                if key in ids:
                    tracks[key] = {**tracks[key], **track}

        result = super()._extract_set(playlist, token)
        for entry in result["entries"]:
            track = tracks.get(entry.get("id"))
            if not track or not track.get("title"):
                continue
            publisher = track.get("publisher_metadata") or {}
            user = track.get("user") or {}
            duration = track.get("duration")
            entry.update(
                title=track["title"],
                artist=publisher.get("artist") or user.get("username"),
                duration=duration / 1000 if isinstance(duration, (int, float)) else None,
                thumbnails=self._extract_thumbnails(track),
            )
        return result


with YoutubeDL({"extract_flat": True, "skip_download": True, "quiet": True,
                "socket_timeout": 5, "extractor_retries": 0}) as ydl:
    ydl.add_info_extractor(SoundcloudSetIE())
    result = ydl.extract_info(sys.argv[1], download=False)
    print(json.dumps(ydl.sanitize_info(result)))
