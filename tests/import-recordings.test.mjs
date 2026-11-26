import assert from 'node:assert/strict';
import test from 'node:test';
import { recordingKey, recordingKeyFromFilename } from '../src/import-recordings.ts';

test('initial import and offline restore use the same provider-scoped recording keys', () => {
  const spotifyId = '0123456789abcdefghijkl';
  const fixtures = [
    [{ spotify_url: `https://open.spotify.com/track/${spotifyId}?si=share` }, `${spotifyId}.m4a`, `spotify:${spotifyId}`],
    [{ spotify_url: '', linked_recording_id: 'youtube:RPnbkp39XqU' }, 'youtube-RPnbkp39XqU (2).m4a', 'youtube:RPnbkp39XqU'],
    [{ spotify_url: '', linked_recording_id: 'soundcloud:9876' }, 'soundcloud-9876.mp3', 'soundcloud:9876'],
  ];
  for (const [source, file, expected] of fixtures) {
    assert.equal(recordingKey(source), expected);
    assert.equal(recordingKeyFromFilename(file), expected);
  }
  assert.equal(recordingKeyFromFilename('unrelated.mp3'), undefined);
  assert.equal(recordingKey({ spotify_url: '', linked_recording_id: 'soundcloud:invalid' }), undefined);
});
