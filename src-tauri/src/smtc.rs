use std::sync::OnceLock;
use base64::Engine;
use tauri::{Emitter, Manager};
use windows::{core::{factory, HSTRING}, Foundation::{TimeSpan, TypedEventHandler}, Media::{MediaPlaybackStatus, MediaPlaybackType, SystemMediaTransportControls, SystemMediaTransportControlsButton as Button, SystemMediaTransportControlsTimelineProperties}, Storage::Streams::{DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference}, Win32::{Foundation::HWND, System::WinRT::ISystemMediaTransportControlsInterop}};

static CONTROLS: OnceLock<SystemMediaTransportControls> = OnceLock::new();

pub fn initialize(app: &tauri::AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("Main window not found")?;
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    let interop: ISystemMediaTransportControlsInterop = factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>().map_err(|e| e.to_string())?;
    let controls: SystemMediaTransportControls = unsafe { interop.GetForWindow(HWND(hwnd.0 as _)) }.map_err(|e| e.to_string())?;
    let setup = || -> windows::core::Result<()> {
        controls.SetIsPlayEnabled(true)?;
        controls.SetIsPauseEnabled(true)?;
        controls.SetIsNextEnabled(true)?;
        controls.SetIsPreviousEnabled(true)?;
        let target = window.clone();
        controls.ButtonPressed(&TypedEventHandler::new(move |_, args: windows::core::Ref<windows::Media::SystemMediaTransportControlsButtonPressedEventArgs>| {
            if let Some(args) = args.as_ref() {
                let action = match args.Button()? { Button::Play => "play", Button::Pause => "pause", Button::Next => "next", Button::Previous => "previous", _ => return Ok(()) };
                let _ = target.emit("smtc-command", (action, 0.0_f64));
            }
            Ok(())
        }))?;
        let target = window.clone();
        controls.PlaybackPositionChangeRequested(&TypedEventHandler::new(move |_, args: windows::core::Ref<windows::Media::PlaybackPositionChangeRequestedEventArgs>| {
            if let Some(args) = args.as_ref() { let _ = target.emit("smtc-command", ("seek", args.RequestedPlaybackPosition()?.Duration as f64 / 10_000_000.0)); }
            Ok(())
        }))?;
        controls.SetPlaybackStatus(MediaPlaybackStatus::Stopped)?;
        controls.SetIsEnabled(true)?;
        Ok(())
    };
    setup().map_err(|e| e.to_string())?;
    CONTROLS.set(controls).map_err(|_| "SMTC already initialized".to_string())
}

pub fn update(state: &str, position: f64, duration: f64) -> Result<(), String> {
    let controls = CONTROLS.get().ok_or("SMTC unavailable")?;
    let status = match state { "playing" => MediaPlaybackStatus::Playing, "paused" => MediaPlaybackStatus::Paused, _ => MediaPlaybackStatus::Stopped };
    let result = || -> windows::core::Result<()> {
        controls.SetPlaybackStatus(status)?;
        {
            let span = |seconds: f64| TimeSpan { Duration: (seconds * 10_000_000.0) as i64 };
            let duration = if duration.is_finite() && duration > 0.0 { duration } else { 0.0 };
            let position = if position.is_finite() { position.clamp(0.0, duration) } else { 0.0 };
            let timeline = SystemMediaTransportControlsTimelineProperties::new()?;
            timeline.SetStartTime(span(0.0))?;
            timeline.SetEndTime(span(duration))?;
            timeline.SetMinSeekTime(span(0.0))?;
            timeline.SetMaxSeekTime(span(duration))?;
            timeline.SetPosition(span(position))?;
            controls.UpdateTimelineProperties(&timeline)?;
        }
        Ok(())
    };
    result().map_err(|e| e.to_string())
}

pub async fn metadata(title: &str, artist: &str, album: &str, artwork: Option<&str>) -> Result<(), String> {
    let controls = CONTROLS.get().ok_or("SMTC unavailable")?;
    let result = async {
        let updater = controls.DisplayUpdater()?;
        updater.ClearAll()?;
        updater.SetType(MediaPlaybackType::Music)?;
        let music = updater.MusicProperties()?;
        music.SetTitle(&HSTRING::from(title))?;
        music.SetArtist(&HSTRING::from(artist))?;
        music.SetAlbumTitle(&HSTRING::from(album))?;
        if let Some(bytes) = artwork.and_then(|a| base64::engine::general_purpose::STANDARD.decode(a).ok()).filter(|b| b.len() <= 10_000_000) {
            let stream = InMemoryRandomAccessStream::new()?;
            let writer = DataWriter::CreateDataWriter(&stream.GetOutputStreamAt(0)?)?;
            writer.WriteBytes(&bytes)?;
            writer.StoreAsync()?.await?;
            writer.DetachStream()?;
            updater.SetThumbnail(&RandomAccessStreamReference::CreateFromStream(&stream)?)?;
        }
        updater.Update()
    };
    result.await.map_err(|e: windows::core::Error| e.to_string())
}
