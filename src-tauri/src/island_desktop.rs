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

#[derive(Serialize)]
pub struct AppIdentity {
    name: Option<String>,
    pixels: Option<String>,
}

fn packaged_id(pid: u32) -> Option<String> {
    use windows_sys::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let mut len = 0;
        GetApplicationUserModelId(process, &mut len, null_mut());
        let mut buffer = vec![0u16; len as usize];
        let result = if len > 0
            && len < 4096
            && GetApplicationUserModelId(process, &mut len, buffer.as_mut_ptr()) == 0
        {
            Some(String::from_utf16_lossy(
                &buffer[..len.saturating_sub(1) as usize],
            ))
        } else {
            None
        };
        CloseHandle(process);
        result
    }
}

fn window_app_id(hwnd: HWND) -> Option<String> {
    unsafe extern "system" fn find_child(hwnd: HWND, context: LPARAM) -> i32 {
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
        }
        if let Some(id) = packaged_id(pid) {
            unsafe {
                *(context as *mut Option<String>) = Some(id);
            }
            return 0;
        }
        1
    }
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
    }
    let mut id = packaged_id(pid);
    if id.is_none() {
        unsafe {
            EnumChildWindows(hwnd, Some(find_child), &mut id as *mut _ as LPARAM);
        }
    }
    id
}

fn executable_name(path: &Path) -> Option<String> {
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };
    unsafe {
        let filename = wide(path);
        let size = GetFileVersionInfoSizeW(filename.as_ptr(), null_mut());
        if size == 0 || size > 4 * 1024 * 1024 {
            return None;
        }
        let mut bytes = vec![0u8; size as usize];
        if GetFileVersionInfoW(filename.as_ptr(), 0, size, bytes.as_mut_ptr().cast()) == 0 {
            return None;
        }
        let mut translations = null_mut();
        let mut length = 0;
        if VerQueryValueW(
            bytes.as_ptr().cast(),
            wide("\\VarFileInfo\\Translation").as_ptr(),
            &mut translations,
            &mut length,
        ) == 0
            || length < 4
        {
            return None;
        }
        let languages = std::slice::from_raw_parts(translations.cast::<u16>(), length as usize / 2);
        for pair in languages.chunks_exact(2) {
            for property in ["FileDescription", "ProductName"] {
                let query = wide(format!(
                    "\\StringFileInfo\\{:04x}{:04x}\\{}",
                    pair[0], pair[1], property
                ));
                let mut value = null_mut();
                let mut chars = 0;
                if VerQueryValueW(
                    bytes.as_ptr().cast(),
                    query.as_ptr(),
                    &mut value,
                    &mut chars,
                ) != 0
                    && chars > 1
                {
                    let text = String::from_utf16_lossy(std::slice::from_raw_parts(
                        value.cast::<u16>(),
                        chars.saturating_sub(1) as usize,
                    ));
                    if !text.trim().is_empty() {
                        return Some(text.trim().to_owned());
                    }
                }
            }
        }
        None
    }
}

pub fn friendly_executable_name(path: &str) -> Option<String> {
    use std::sync::{Mutex, OnceLock};
    static NAMES: OnceLock<Mutex<std::collections::HashMap<String, String>>> = OnceLock::new();
    let names = NAMES.get_or_init(Default::default);
    if let Ok(cache) = names.lock() {
        if let Some(name) = cache.get(path) {
            return Some(name.clone());
        }
    }
    let name = executable_name(Path::new(path))?;
    if let Ok(mut cache) = names.lock() {
        if cache.len() >= 128 {
            cache.clear();
        }
        cache.insert(path.to_owned(), name.clone());
    }
    Some(name)
}

fn shell_item(parsing_name: &str) -> Option<windows::Win32::UI::Shell::IShellItem> {
    use windows::{Win32::UI::Shell::SHCreateItemFromParsingName, core::PCWSTR};
    let name = wide(parsing_name);
    unsafe { SHCreateItemFromParsingName(PCWSTR(name.as_ptr()), None).ok() }
}

fn shell_name(item: &windows::Win32::UI::Shell::IShellItem) -> Option<String> {
    use windows::Win32::{System::Com::CoTaskMemFree, UI::Shell::SIGDN_NORMALDISPLAY};
    unsafe {
        let name = item.GetDisplayName(SIGDN_NORMALDISPLAY).ok()?;
        let text = name.to_string().ok();
        CoTaskMemFree(Some(name.0.cast()));
        text.filter(|name| !name.trim().is_empty())
    }
}

const ICON_SIDE: i32 = 64;

fn icon_pixels(icon: HICON) -> Option<Vec<u8>> {
    unsafe {
        let dc = CreateCompatibleDC(null_mut());
        if dc.is_null() {
            return None;
        }
        let mut pixels = null_mut();
        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = ICON_SIDE;
        info.bmiHeader.biHeight = -ICON_SIDE;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut pixels, null_mut(), 0);
        if bitmap.is_null() || pixels.is_null() {
            if !bitmap.is_null() {
                DeleteObject(bitmap);
            }
            DeleteDC(dc);
            return None;
        }
        let old = SelectObject(dc, bitmap);
        std::ptr::write_bytes(pixels, 0, (ICON_SIDE * ICON_SIDE * 4) as usize);
        let ok = DrawIconEx(
            dc,
            0,
            0,
            icon,
            ICON_SIDE,
            ICON_SIDE,
            0,
            null_mut(),
            DI_NORMAL,
        ) != 0;
        GdiFlush();
        let data =
            std::slice::from_raw_parts(pixels.cast::<u8>(), (ICON_SIDE * ICON_SIDE * 4) as usize)
                .to_vec();
        SelectObject(dc, old);
        DeleteObject(bitmap);
        DeleteDC(dc);
        (ok && data.chunks_exact(4).any(|pixel| pixel[3] != 0)).then_some(data)
    }
}

fn shell_pixels(item: &windows::Win32::UI::Shell::IShellItem) -> Option<Vec<u8>> {
    use windows::{
        Win32::{
            Foundation::SIZE,
            UI::Shell::{IShellItemImageFactory, SIIGBF_ICONONLY},
        },
        core::Interface,
    };
    unsafe {
        let factory: IShellItemImageFactory = item.cast().ok()?;
        let bitmap = factory
            .GetImage(
                SIZE {
                    cx: ICON_SIDE,
                    cy: ICON_SIDE,
                },
                SIIGBF_ICONONLY,
            )
            .ok()?;
        let handle = bitmap.0 as HBITMAP;
        let mut dimensions = BITMAP::default();
        if GetObjectW(
            handle,
            std::mem::size_of::<BITMAP>() as i32,
            (&mut dimensions as *mut BITMAP).cast(),
        ) == 0
            || dimensions.bmWidth <= 0
            || dimensions.bmHeight <= 0
            || dimensions.bmWidth > 512
            || dimensions.bmHeight > 512
        {
            DeleteObject(handle);
            return None;
        }
        let dc = CreateCompatibleDC(null_mut());
        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = dimensions.bmWidth;
        info.bmiHeader.biHeight = -dimensions.bmHeight;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        let mut data = vec![0u8; (dimensions.bmWidth * dimensions.bmHeight * 4) as usize];
        let copied = !dc.is_null()
            && GetDIBits(
                dc,
                handle,
                0,
                dimensions.bmHeight as u32,
                data.as_mut_ptr().cast(),
                &mut info,
                DIB_RGB_COLORS,
            ) == dimensions.bmHeight;
        if !dc.is_null() {
            DeleteDC(dc);
        }
        DeleteObject(handle);
        if !copied || !data.chunks_exact(4).any(|pixel| pixel[3] != 0) {
            return None;
        }
        if dimensions.bmWidth == ICON_SIDE && dimensions.bmHeight == ICON_SIDE {
            return Some(data);
        }
        let mut scaled = vec![0u8; (ICON_SIDE * ICON_SIDE * 4) as usize];
        for y in 0..ICON_SIDE {
            for x in 0..ICON_SIDE {
                let target = ((y * ICON_SIDE + x) * 4) as usize;
                let source_x = ((x as f64 + 0.5) * f64::from(dimensions.bmWidth)
                    / f64::from(ICON_SIDE) - 0.5).clamp(0.0, f64::from(dimensions.bmWidth - 1));
                let source_y = ((y as f64 + 0.5) * f64::from(dimensions.bmHeight)
                    / f64::from(ICON_SIDE) - 0.5).clamp(0.0, f64::from(dimensions.bmHeight - 1));
                let x0 = source_x as i32;
                let y0 = source_y as i32;
                let x1 = (x0 + 1).min(dimensions.bmWidth - 1);
                let y1 = (y0 + 1).min(dimensions.bmHeight - 1);
                let x_weight = source_x - f64::from(x0);
                let y_weight = source_y - f64::from(y0);
                for channel in 0..4 {
                    let pixel = |column: i32, row: i32| {
                        f64::from(data[((row * dimensions.bmWidth + column) * 4) as usize + channel])
                    };
                    let upper = pixel(x0, y0) * (1.0 - x_weight) + pixel(x1, y0) * x_weight;
                    let lower = pixel(x0, y1) * (1.0 - x_weight) + pixel(x1, y1) * x_weight;
                    scaled[target + channel] = (upper * (1.0 - y_weight) + lower * y_weight).round() as u8;
                }
            }
        }
        Some(scaled)
    }
}

pub fn app_identity(path: Option<&str>, id: Option<isize>) -> AppIdentity {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let hwnd = id.unwrap_or_default() as HWND;
    let valid_window = !hwnd.is_null() && unsafe { IsWindow(hwnd) } != 0;
    let app_id = valid_window.then(|| window_app_id(hwnd)).flatten();
    let app_item = app_id
        .as_ref()
        .and_then(|id| shell_item(&format!("shell:AppsFolder\\{id}")));
    let path_item = path
        .filter(|path| Path::new(path).is_absolute())
        .and_then(shell_item);
    let name = app_item
        .as_ref()
        .and_then(shell_name)
        .or_else(|| {
            path.filter(|path| !path.to_ascii_lowercase().ends_with(".lnk"))
                .and_then(|path| executable_name(Path::new(path)))
        })
        .or_else(|| path_item.as_ref().and_then(shell_name));

    let mut pixels = None;
    if valid_window {
        unsafe {
            for kind in [ICON_BIG, ICON_SMALL2, ICON_SMALL] {
                let mut result = 0usize;
                if SendMessageTimeoutW(
                    hwnd,
                    WM_GETICON,
                    kind as usize,
                    0,
                    SMTO_ABORTIFHUNG | SMTO_BLOCK,
                    100,
                    &mut result,
                ) != 0
                    && result != 0
                {
                    pixels = icon_pixels(result as HICON);
                    if pixels.is_some() {
                        break;
                    }
                }
            }
            if pixels.is_none() {
                for index in [GCLP_HICON, GCLP_HICONSM] {
                    let icon = GetClassLongPtrW(hwnd, index) as HICON;
                    if !icon.is_null() {
                        pixels = icon_pixels(icon);
                        if pixels.is_some() {
                            break;
                        }
                    }
                }
            }
        }
    }
    if pixels.is_none() {
        pixels = app_item.as_ref().and_then(shell_pixels);
    }
    if pixels.is_none() {
        pixels = path_item.as_ref().and_then(shell_pixels);
    }
    if pixels.is_none() {
        if let Some(path) = path.filter(|path| Path::new(path).is_absolute()) {
            let mut file = SHFILEINFOW::default();
            unsafe {
                if SHGetFileInfoW(
                    wide(path).as_ptr(),
                    0,
                    &mut file,
                    std::mem::size_of_val(&file) as u32,
                    SHGFI_ICON | SHGFI_LARGEICON,
                ) != 0
                    && !file.hIcon.is_null()
                {
                    pixels = icon_pixels(file.hIcon);
                    DestroyIcon(file.hIcon);
                }
            }
        }
    }
    // GDI icon pixels are BGRA with premultiplied alpha. Convert to straight RGBA.
    let pixels = pixels.and_then(|mut data| {
        if !data.chunks_exact(4).any(|pixel| pixel[3] != 0) {
            return None;
        }
        for pixel in data.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            let alpha = u32::from(pixel[3]);
            if alpha > 0 {
                for channel in &mut pixel[..3] {
                    *channel = ((u32::from(*channel) * 255 + alpha / 2) / alpha).min(255) as u8;
                }
            }
        }
        Some(STANDARD.encode(data))
    });
    AppIdentity { name, pixels }
}

#[cfg(test)]
mod icon_tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};

    #[test]
    fn window_icon_retains_transparent_pixels() {
        unsafe {
            let class = wide("STATIC");
            let hwnd = CreateWindowExW(
                0,
                class.as_ptr(),
                null(),
                WS_POPUP,
                0,
                0,
                80,
                80,
                null_mut(),
                null_mut(),
                null_mut(),
                null(),
            );
            assert!(!hwnd.is_null());
            let icon = LoadIconW(null_mut(), IDI_APPLICATION);
            assert!(!icon.is_null());
            SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, icon as isize);
            let identity = app_identity(None, Some(hwnd as isize));
            DestroyWindow(hwnd);
            let pixels = STANDARD
                .decode(identity.pixels.expect("window icon"))
                .unwrap();
            assert_eq!(pixels.len(), (ICON_SIDE * ICON_SIDE * 4) as usize);
            assert!(pixels.chunks_exact(4).any(|pixel| pixel[3] == 0));
            assert!(pixels.chunks_exact(4).any(|pixel| pixel[3] > 0));
        }
    }

    #[test]
    fn executable_icon_fallback_uses_shell_image() {
        use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize};
        unsafe {
            let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
            let path = std::env::current_exe().unwrap();
            let identity = app_identity(path.to_str(), None);
            if initialized {
                CoUninitialize();
            }
            let pixels = STANDARD.decode(identity.pixels.expect("executable icon")).unwrap();
            assert_eq!(pixels.len(), (ICON_SIDE * ICON_SIDE * 4) as usize);
            assert!(pixels.chunks_exact(4).any(|pixel| pixel[3] > 0));
        }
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
    memory_used: u64,
    memory_total: u64,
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
        memory_used: memory.ullTotalPhys.saturating_sub(memory.ullAvailPhys),
        memory_total: memory.ullTotalPhys,
        battery: (power_available && power.BatteryLifePercent <= 100)
            .then_some(power.BatteryLifePercent),
        charging: power_available && power.BatteryFlag != 255 && power.BatteryFlag & 8 != 0,
        plugged_in: power_available && power.ACLineStatus == 1,
    })
}
