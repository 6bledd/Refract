use serde::Serialize;
use std::{
    ffi::OsStr,
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, HWND, LPARAM},
    Graphics::{
        Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute},
        Gdi::*,
    },
    System::{
        DataExchange::*,
        Memory::*,
        Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
        SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::{
            GetSystemTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        },
    },
    UI::{Input::KeyboardAndMouse::*, Shell::*, WindowsAndMessaging::*},
};

fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

pub fn process_path(pid: u32) -> Option<String> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let mut path = vec![0u16; 1024];
    let mut length = path.len() as u32;
    let success = unsafe {
        let success = QueryFullProcessImageNameW(handle, 0, path.as_mut_ptr(), &mut length);
        CloseHandle(handle);
        success != 0
    };
    success.then(|| String::from_utf16_lossy(&path[..length as usize]))
}

fn desktop_window(hwnd: HWND) -> bool {
    if hwnd.is_null() || unsafe { IsWindowVisible(hwnd) } == 0 {
        return false;
    }
    let style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    if style & WS_EX_TOOLWINDOW != 0 || !unsafe { GetWindow(hwnd, GW_OWNER) }.is_null() {
        return false;
    }
    let mut cloaked = 0u32;
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED as u32,
            (&mut cloaked as *mut u32).cast(),
            4,
        );
    }
    cloaked == 0
}

#[derive(Serialize)]
pub struct Application {
    name: String,
    path: Option<String>,
    window: Option<isize>,
}

pub fn running_apps() -> Vec<Application> {
    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> i32 {
        if !desktop_window(hwnd) {
            return 1;
        }
        let mut title = [0u16; 256];
        let length = unsafe { GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32) };
        if length == 0 {
            return 1;
        }
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
        }
        let list = unsafe { &mut *(data as *mut Vec<Application>) };
        list.push(Application {
            name: String::from_utf16_lossy(&title[..length as usize]),
            path: process_path(pid),
            window: Some(hwnd as isize),
        });
        i32::from(list.len() < 80)
    }
    let mut list = Vec::<Application>::new();
    unsafe {
        EnumWindows(Some(collect), &mut list as *mut _ as LPARAM);
    }
    list
}

pub fn search_apps(query: &str) -> Vec<Application> {
    fn scan(directory: &Path, query: &str, results: &mut Vec<Application>, depth: u8) {
        let Ok(entries) = std::fs::read_dir(directory) else {
            return;
        };
        for entry in entries.flatten() {
            if results.len() >= 40 {
                return;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() && depth > 0 {
                scan(&path, query, results, depth - 1);
            } else if kind.is_file()
                && path
                    .extension()
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("lnk"))
            {
                let name = path.file_stem().unwrap_or_default().to_string_lossy();
                if name.to_lowercase().contains(query) {
                    results.push(Application {
                        name: name.into_owned(),
                        path: Some(path.to_string_lossy().into_owned()),
                        window: None,
                    });
                }
            }
        }
    }
    let mut results = Vec::new();
    for root in ["APPDATA", "ProgramData"] {
        if let Some(base) = std::env::var_os(root) {
            scan(
                &Path::new(&base).join("Microsoft/Windows/Start Menu/Programs"),
                &query.trim().to_lowercase(),
                &mut results,
                5,
            );
        }
    }
    results.sort_by_cached_key(|app| app.name.to_lowercase());
    results.dedup_by(|a, b| a.name.eq_ignore_ascii_case(&b.name));
    results
}

pub fn app_icon(path: &Path) -> Option<String> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    if !path.is_absolute() {
        return None;
    }
    let mut file = SHFILEINFOW::default();
    unsafe {
        if SHGetFileInfoW(
            wide(path).as_ptr(),
            0,
            &mut file,
            std::mem::size_of_val(&file) as u32,
            SHGFI_ICON | SHGFI_SMALLICON,
        ) == 0
            || file.hIcon.is_null()
        {
            return None;
        }
        const SIDE: i32 = 24;
        let dc = CreateCompatibleDC(null_mut());
        let mut pixels = null_mut();
        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = SIDE;
        info.bmiHeader.biHeight = SIDE;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut pixels, null_mut(), 0);
        let mut icon = None;
        if !dc.is_null() && !bitmap.is_null() && !pixels.is_null() {
            let previous = SelectObject(dc, bitmap);
            let bg = std::slice::from_raw_parts_mut(pixels.cast::<u32>(), (SIDE * SIDE) as usize);
            bg.fill(0xff23252b);
            if DrawIconEx(dc, 0, 0, file.hIcon, SIDE, SIDE, 0, null_mut(), DI_NORMAL) != 0 {
                GdiFlush();
                let bytes =
                    std::slice::from_raw_parts(pixels.cast::<u8>(), (SIDE * SIDE * 4) as usize);
                let mut bmp = Vec::with_capacity(54 + bytes.len());
                bmp.extend(b"BM");
                bmp.extend(((bytes.len() + 54) as u32).to_le_bytes());
                bmp.extend([0; 4]);
                bmp.extend(54u32.to_le_bytes());
                bmp.extend(40u32.to_le_bytes());
                bmp.extend(SIDE.to_le_bytes());
                bmp.extend(SIDE.to_le_bytes());
                bmp.extend(1u16.to_le_bytes());
                bmp.extend(32u16.to_le_bytes());
                bmp.extend([0; 24]);
                bmp.extend(bytes);
                icon = Some(format!("data:image/bmp;base64,{}", STANDARD.encode(bmp)));
            }
            SelectObject(dc, previous);
        }
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        if !dc.is_null() {
            DeleteDC(dc);
        }
        DestroyIcon(file.hIcon);
        icon
    }
}

pub fn open(target: &str) -> Result<(), String> {
    let path = Path::new(target);
    if !target.starts_with("ms-settings:") && (!path.is_absolute() || !path.exists()) {
        return Err("This file is no longer available.".into());
    }
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            wide("open").as_ptr(),
            wide(target).as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err("Windows could not open this item.".into());
    }
    Ok(())
}

pub fn switch(id: isize) -> Result<(), String> {
    let hwnd = id as HWND;
    if !desktop_window(hwnd) {
        return Err("This window is no longer available.".into());
    }
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindowAsync(hwnd, SW_RESTORE);
        }
        if SetForegroundWindow(hwnd) == 0 {
            return Err("Windows declined to activate this window.".into());
        }
    }
    Ok(())
}

pub fn send_keys(action: &str) -> Result<(), String> {
    let sequence = match action {
        "region" => [VK_LWIN, VK_SHIFT, u16::from(b'S')],
        "screenshot" => [VK_LWIN, VK_SNAPSHOT, 0],
        "record" => [VK_LWIN, VK_MENU, u16::from(b'R')],
        _ => return Err("Unknown capture shortcut.".into()),
    };
    let keys: Vec<_> = sequence.into_iter().filter(|key| *key != 0).collect();
    let input = |key, flags| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                dwFlags: flags,
                ..Default::default()
            },
        },
    };
    let events: Vec<_> = keys
        .iter()
        .map(|key| input(*key, 0))
        .chain(keys.iter().rev().map(|key| input(*key, KEYEVENTF_KEYUP)))
        .collect();
    let count = unsafe {
        SendInput(
            events.len() as u32,
            events.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        )
    };
    if count != events.len() as u32 {
        return Err("Windows rejected the capture shortcut.".into());
    }
    Ok(())
}

pub fn clipboard_sequence() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

const UNICODE_TEXT: u32 = 13;

pub fn clipboard_text() -> Option<String> {
    unsafe {
        if OpenClipboard(null_mut()) == 0 {
            return None;
        }
        let excluded =
            RegisterClipboardFormatW(wide("ExcludeClipboardContentFromMonitorProcessing").as_ptr());
        let history = RegisterClipboardFormatW(wide("CanIncludeInClipboardHistory").as_ptr());
        let history_value = GetClipboardData(history);
        let mut allowed = IsClipboardFormatAvailable(excluded) == 0;
        if !history_value.is_null() && GlobalSize(history_value) >= 4 {
            let value = GlobalLock(history_value).cast::<u32>();
            if !value.is_null() {
                allowed &= *value != 0;
                GlobalUnlock(history_value);
            }
        }
        let handle = if allowed {
            GetClipboardData(UNICODE_TEXT)
        } else {
            null_mut()
        };
        let text = if handle.is_null() {
            None
        } else {
            let size = GlobalSize(handle) / 2;
            let data = GlobalLock(handle).cast::<u16>();
            if data.is_null() {
                None
            } else {
                let sample = std::slice::from_raw_parts(data, size.min(4097));
                let text = sample
                    .iter()
                    .position(|&c| c == 0)
                    .map(|end| String::from_utf16_lossy(&sample[..end]));
                GlobalUnlock(handle);
                text.filter(|text| !text.is_empty())
            }
        };
        CloseClipboard();
        text
    }
}

pub fn write_clipboard(hwnd: HWND, value: &str) -> Result<(), String> {
    if value.len() > 16384 || value.contains('\0') {
        return Err("Clipboard item is too large or invalid.".into());
    }
    let value = wide(value);
    let bytes = value.len() * 2;
    unsafe {
        let handle = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if handle.is_null() {
            return Err("Could not allocate clipboard data.".into());
        }
        let destination = GlobalLock(handle).cast::<u16>();
        if destination.is_null() {
            windows_sys::Win32::Foundation::GlobalFree(handle);
            return Err("Could not prepare clipboard data.".into());
        }
        std::ptr::copy_nonoverlapping(value.as_ptr(), destination, value.len());
        GlobalUnlock(handle);
        let mut success = false;
        if OpenClipboard(hwnd) != 0 {
            success = EmptyClipboard() != 0 && !SetClipboardData(UNICODE_TEXT, handle).is_null();
            CloseClipboard();
        }
        if !success {
            windows_sys::Win32::Foundation::GlobalFree(handle);
            return Err("Could not update the Windows clipboard.".into());
        }
    }
    Ok(())
}

#[derive(Serialize)]
pub struct SystemSample {
    idle: u64,
    total: u64,
    memory: u32,
    battery: Option<u8>,
    charging: bool,
    plugged_in: bool,
}

pub fn system_sample() -> Result<SystemSample, String> {
    let (mut idle, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    let mut memory = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let mut power = SYSTEM_POWER_STATUS::default();
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0
        || unsafe { GlobalMemoryStatusEx(&mut memory) } == 0
    {
        return Err("Windows system metrics are unavailable.".into());
    }
    let power_available = unsafe { GetSystemPowerStatus(&mut power) } != 0;
    let ticks = |time: FILETIME| {
        (u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)) / 10000
    };
    Ok(SystemSample {
        idle: ticks(idle),
        total: ticks(kernel) + ticks(user),
        memory: memory.dwMemoryLoad,
        battery: (power_available && power.BatteryLifePercent <= 100)
            .then_some(power.BatteryLifePercent),
        charging: power_available && power.BatteryFlag != 255 && power.BatteryFlag & 8 != 0,
        plugged_in: power_available && power.ACLineStatus == 1,
    })
}
