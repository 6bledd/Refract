use serde::Serialize;
use windows::{
    Win32::{
        Devices::FunctionDiscovery::PKEY_Device_FriendlyName,
        Media::Audio::{Endpoints::IAudioEndpointVolume, *},
        System::Com::{
            CLSCTX_ALL, CoCreateInstance, CoTaskMemFree, STGM_READ,
            StructuredStorage::{PropVariantClear, PropVariantToStringAlloc},
        },
    },
    core::{Interface, PWSTR, Result},
};

#[derive(Serialize)]
pub struct Mixer {
    volume: f32,
    muted: bool,
    output: String,
    sessions: Vec<Session>,
}

#[derive(Serialize)]
struct Session {
    id: String,
    name: String,
    path: Option<String>,
    volume: f32,
    muted: bool,
}

fn owned_string(value: PWSTR) -> String {
    unsafe {
        let text = value.to_string().unwrap_or_default();
        CoTaskMemFree(Some(value.0.cast()));
        text
    }
}

fn default_endpoint() -> Result<IMMDevice> {
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia)
    }
}

fn endpoint_name(endpoint: &IMMDevice) -> Result<String> {
    unsafe {
        let store = endpoint.OpenPropertyStore(STGM_READ)?;
        let mut property = store.GetValue(&PKEY_Device_FriendlyName)?;
        let name = PropVariantToStringAlloc(&property).map(owned_string);
        let _ = PropVariantClear(&mut property);
        name
    }
}

fn sessions(endpoint: &IMMDevice) -> Result<Vec<(Session, ISimpleAudioVolume)>> {
    unsafe {
        let manager: IAudioSessionManager2 = endpoint.Activate(CLSCTX_ALL, None)?;
        let enumerator = manager.GetSessionEnumerator()?;
        let count = enumerator.GetCount()?;
        Ok((0..count)
            .filter_map(|index| {
                let control = enumerator.GetSession(index).ok()?;
                if control.GetState().ok()? == AudioSessionStateExpired {
                    return None;
                }
                let info: IAudioSessionControl2 = control.cast().ok()?;
                let volume: ISimpleAudioVolume = control.cast().ok()?;
                let pid = info.GetProcessId().ok()?;
                let display = control
                    .GetDisplayName()
                    .map(owned_string)
                    .unwrap_or_default();
                let path = (pid != 0).then(|| super::island_desktop::process_path(pid)).flatten();
                let native_name = path.as_deref().and_then(super::island_desktop::friendly_executable_name);
                let name = if pid == 0 {
                    "System sounds".into()
                } else if let Some(name) = native_name {
                    name
                } else if display.is_empty() || display.starts_with('@') {
                    path.as_deref()
                        .and_then(|path| {
                            std::path::Path::new(&path)
                                .file_stem()
                                .map(|name| name.to_string_lossy().into_owned())
                        })
                        .unwrap_or_else(|| format!("Application {pid}"))
                } else {
                    display
                };
                Some((
                    Session {
                        id: owned_string(info.GetSessionInstanceIdentifier().ok()?),
                        name,
                        path,
                        volume: volume.GetMasterVolume().ok()?,
                        muted: volume.GetMute().ok()?.as_bool(),
                    },
                    volume,
                ))
            })
            .collect())
    }
}

pub fn mixer(include_sessions: bool) -> Result<Mixer> {
    unsafe {
        let endpoint = default_endpoint()?;
        let master: IAudioEndpointVolume = endpoint.Activate(CLSCTX_ALL, None)?;
        Ok(Mixer {
            volume: master.GetMasterVolumeLevelScalar()?,
            muted: master.GetMute()?.as_bool(),
            output: endpoint_name(&endpoint).unwrap_or_else(|_| "Default output".into()),
            sessions: if include_sessions {
                sessions(&endpoint)?
                    .into_iter()
                    .map(|(session, _)| session)
                    .collect()
            } else {
                Vec::new()
            },
        })
    }
}

pub fn adjust(session: Option<String>, volume: Option<f32>, mute: Option<bool>) -> Result<()> {
    unsafe {
        let endpoint = default_endpoint()?;
        if let Some(id) = session {
            if let Some((_, control)) = sessions(&endpoint)?
                .into_iter()
                .find(|(session, _)| session.id == id)
            {
                if let Some(volume) = volume {
                    control.SetMasterVolume(volume.clamp(0.0, 1.0), std::ptr::null())?;
                }
                if let Some(muted) = mute {
                    control.SetMute(muted, std::ptr::null())?;
                }
            }
        } else {
            let master: IAudioEndpointVolume = endpoint.Activate(CLSCTX_ALL, None)?;
            if let Some(volume) = volume {
                master.SetMasterVolumeLevelScalar(volume.clamp(0.0, 1.0), std::ptr::null())?;
            }
            if let Some(muted) = mute {
                master.SetMute(muted, std::ptr::null())?;
            }
        }
    }
    Ok(())
}
