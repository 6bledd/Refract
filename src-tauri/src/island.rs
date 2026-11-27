use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IslandConfig {
    enabled: bool,
    monitor: String,
    region: String,
    activation_delay: u64,
    dismissal_delay: u64,
    animation: u64,
    width: u32,
    height: u32,
    radius: u32,
    fullscreen: bool,
    maximized: bool,
    shortcut: bool,
    clipboard: bool,
}

#[derive(Serialize)]
pub struct Display {
    id: String,
    name: String,
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        ptr::{null, null_mut},
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, AtomicIsize, Ordering::Relaxed},
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use tauri::{
        AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
        WebviewWindowBuilder,
    };
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Dwm::{
            DWMNCRP_DISABLED, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE, DWMWA_NCRENDERING_POLICY,
            DwmSetWindowAttribute,
        },
        Graphics::Gdi::*,
        UI::{
            Input::KeyboardAndMouse::*,
            Shell::{
                ABE_BOTTOM, ABE_LEFT, ABE_RIGHT, ABE_TOP, ABM_GETAUTOHIDEBAREX, APPBARDATA,
                DefSubclassProc, RemoveWindowSubclass, SHAppBarMessage, SetWindowSubclass,
            },
            WindowsAndMessaging::*,
        },
    };

    const LABEL: &str = "refract-island";
    const FRAME_SUBCLASS: usize = 1;

    unsafe extern "system" fn frameless_window(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        id: usize,
        _: usize,
    ) -> LRESULT {
        unsafe {
            match message {
                WM_NCCALCSIZE | WM_NCPAINT => 0,
                // Update activation state without asking Windows to repaint a caption.
                WM_NCACTIVATE => DefSubclassProc(hwnd, message, wparam, -1),
                WM_NCHITTEST => HTCLIENT as LRESULT,
                WM_NCDESTROY => {
                    RemoveWindowSubclass(hwnd, Some(frameless_window), id);
                    DefSubclassProc(hwnd, message, wparam, lparam)
                }
                _ => DefSubclassProc(hwnd, message, wparam, lparam),
            }
        }
    }

    thread_local! {
        static MAIN_ENVIRONMENT: std::cell::RefCell<Option<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment>> =
            const { std::cell::RefCell::new(None) };
    }

    #[derive(Default)]
    pub struct Island {
        worker: Mutex<Option<Worker>>,
        shelf: Mutex<Vec<String>>,
        clipboard: Arc<Mutex<std::collections::VecDeque<String>>>,
    }

    #[derive(Default)]
    struct Signals {
        stop: AtomicBool,
        pinned: AtomicBool,
        interacting: AtomicBool,
        hwnd: AtomicIsize,
        dismiss: AtomicBool,
        previous: AtomicIsize,
    }

    struct Worker {
        signals: Arc<Signals>,
        thread: Option<JoinHandle<()>>,
        config: IslandConfig,
    }

    impl Drop for Worker {
        fn drop(&mut self) {
            self.signals.stop.store(true, Relaxed);
            if let Some(thread) = self.thread.take() {
                thread.thread().unpark();
                let _ = thread.join();
            }
        }
    }

    #[derive(Clone)]
    struct Monitor {
        id: String,
        bounds: RECT,
        work: RECT,
    }

    fn monitor_info(handle: HMONITOR) -> Option<Monitor> {
        if handle.is_null() {
            return None;
        }
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if unsafe { GetMonitorInfoW(handle, &mut info.monitorInfo) } == 0 {
            return None;
        }
        let id = String::from_utf16_lossy(
            &info.szDevice[..info
                .szDevice
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(info.szDevice.len())],
        );
        Some(Monitor {
            id,
            bounds: info.monitorInfo.rcMonitor,
            work: info.monitorInfo.rcWork,
        })
    }

    pub fn displays() -> Vec<Display> {
        unsafe extern "system" fn collect(
            monitor: HMONITOR,
            _: HDC,
            _: *mut RECT,
            data: LPARAM,
        ) -> i32 {
            if let Some(info) = monitor_info(monitor) {
                let displays = unsafe { &mut *(data as *mut Vec<Display>) };
                displays.push(Display {
                    name: info.id.rsplit('\\').next().unwrap_or(&info.id).to_owned(),
                    id: info.id,
                });
            }
            1
        }
        let mut displays = Vec::<Display>::new();
        unsafe {
            EnumDisplayMonitors(
                null_mut(),
                null(),
                Some(collect),
                &mut displays as *mut _ as LPARAM,
            )
        };
        displays
    }

    fn auto_hide_bar(screen: RECT, edge: u32) -> bool {
        let mut query = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            uEdge: edge,
            rc: screen,
            ..Default::default()
        };
        // Explorer can report its taskbar for both horizontal edges. Check
        // the returned window's physical location before reserving an edge.
        let bar = unsafe { SHAppBarMessage(ABM_GETAUTOHIDEBAREX, &mut query) } as HWND;
        let mut rect = RECT::default();
        if bar.is_null() || unsafe { GetWindowRect(bar, &mut rect) } == 0 {
            return false;
        }
        const EDGE_TOLERANCE: i32 = 8;
        let horizontal = rect.right - rect.left >= rect.bottom - rect.top;
        let touches = |start: i32, end: i32, edge: i32| {
            start <= edge + EDGE_TOLERANCE && end >= edge - EDGE_TOLERANCE
        };
        match edge {
            ABE_TOP => horizontal && touches(rect.top, rect.bottom, screen.top),
            ABE_BOTTOM => horizontal && touches(rect.top, rect.bottom, screen.bottom),
            ABE_LEFT => !horizontal && touches(rect.left, rect.right, screen.left),
            ABE_RIGHT => !horizontal && touches(rect.left, rect.right, screen.right),
            _ => false,
        }
    }

    fn safe_work_area(monitor: &Monitor, reserve: i32) -> RECT {
        let mut work = monitor.work;
        let bounds = monitor.bounds;
        if work.left == bounds.left && auto_hide_bar(bounds, ABE_LEFT) {
            work.left += reserve;
        }
        if work.right == bounds.right && auto_hide_bar(bounds, ABE_RIGHT) {
            work.right -= reserve;
        }
        if work.top == bounds.top && auto_hide_bar(bounds, ABE_TOP) {
            work.top += reserve;
        }
        if work.bottom == bounds.bottom && auto_hide_bar(bounds, ABE_BOTTOM) {
            work.bottom -= reserve;
        }
        work
    }

    fn contains(rect: RECT, point: POINT) -> bool {
        point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom
    }

    fn blocked(config: &IslandConfig, monitor: &Monitor, island: HWND) -> bool {
        let foreground = unsafe { GetForegroundWindow() };
        if foreground.is_null()
            || foreground == island
            || foreground == unsafe { GetDesktopWindow() }
            || foreground == unsafe { GetShellWindow() }
        {
            return false;
        }
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(foreground, &mut rect) } == 0 {
            return false;
        }
        let screen = monitor.bounds;
        let fullscreen = rect.left <= screen.left
            && rect.right >= screen.right
            && rect.top <= screen.top
            && rect.bottom >= screen.bottom
            && unsafe { IsZoomed(foreground) } == 0;
        let maximized_here = unsafe { IsZoomed(foreground) } != 0
            && rect.left < screen.right
            && rect.right > screen.left
            && rect.top < screen.bottom
            && rect.bottom > screen.top;
        (fullscreen && !config.fullscreen) || (maximized_here && !config.maximized)
    }

    fn log(message: &str) {
        if cfg!(debug_assertions) {
            eprintln!("[Refract Island] {message}");
        }
    }

    fn phase(window: &WebviewWindow, value: &str) -> tauri::Result<()> {
        window.eval(format!(
            "window.dispatchEvent(new CustomEvent('refract-island-phase', {{detail:{}}}))",
            serde_json::json!(value)
        ))
    }

    fn hide(window: &WebviewWindow) -> tauri::Result<()> {
        let hwnd = window.hwnd()?.0 as HWND;
        unsafe {
            ShowWindow(hwnd, SW_HIDE);
        }
        phase(window, "hidden")
    }

    pub fn drag_event(window: &tauri::Window, event: &tauri::DragDropEvent) {
        use tauri::DragDropEvent;
        if window.label() != LABEL {
            return;
        }
        let Some(island) = window.app_handle().get_webview_window(LABEL) else {
            return;
        };
        let detail = match event {
            DragDropEvent::Enter { position, .. } | DragDropEvent::Over { position } => {
                serde_json::json!({"type":"over","position":position})
            }
            DragDropEvent::Drop { paths, position } => {
                serde_json::json!({"type":"drop","position":position,"paths":paths})
            }
            DragDropEvent::Leave => serde_json::json!({"type":"leave"}),
            _ => return,
        };
        let _ = island.eval(format!(
            "window.dispatchEvent(new CustomEvent('refract-island-drag', {{detail:{detail}}}))"
        ));
    }

    fn show(
        app: &AppHandle,
        monitor: &Monitor,
        config: &IslandConfig,
        signals: &Arc<Signals>,
    ) -> tauri::Result<()> {
        signals
            .previous
            .store(unsafe { GetForegroundWindow() } as isize, Relaxed);
        let window = match app.get_webview_window(LABEL) {
            Some(window) => window,
            None => {
                let main = app
                    .get_webview_window("main")
                    .ok_or(tauri::Error::WebviewNotFound)?;
                main.with_webview(|webview| {
                    MAIN_ENVIRONMENT
                        .with(|environment| environment.replace(Some(webview.environment())));
                })?;
                // show runs on Tauri's UI thread, so with_webview runs inline.
                let environment = MAIN_ENVIRONMENT
                    .with(|environment| environment.take())
                    .ok_or(tauri::Error::FailedToReceiveMessage)?;
                let builder =
                    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("island.html".into()))
                        .title("Refract Island")
                        .visible(false)
                        .focused(false)
                        .decorations(false)
                        .resizable(false)
                        .maximizable(false)
                        .minimizable(false)
                        .skip_taskbar(true)
                        .transparent(true)
                        .shadow(false)
                        .with_environment(environment);
                let window = builder.build()?;
                let hwnd = window.hwnd()?.0 as HWND;
                unsafe {
                    if SetWindowSubclass(hwnd, Some(frameless_window), FRAME_SUBCLASS, 0) == 0 {
                        let _ = window.destroy();
                        return Err(std::io::Error::last_os_error().into());
                    }
                    DwmSetWindowAttribute(
                        hwnd,
                        DWMWA_NCRENDERING_POLICY as u32,
                        (&DWMNCRP_DISABLED as *const i32).cast(),
                        std::mem::size_of::<i32>() as u32,
                    );
                    // Windows 11 supports explicit border suppression. The
                    // non-client policy above also covers older versions.
                    DwmSetWindowAttribute(
                        hwnd,
                        DWMWA_BORDER_COLOR as u32,
                        (&DWMWA_COLOR_NONE as *const u32).cast(),
                        std::mem::size_of::<u32>() as u32,
                    );
                }
                log("window created");
                window
            }
        };
        let scale = window
            .available_monitors()?
            .into_iter()
            .find(|display| {
                display.position().x == monitor.bounds.left
                    && display.position().y == monitor.bounds.top
            })
            .map_or(1.0, |display| display.scale_factor());
        let physical = |value: u32| (f64::from(value) * scale).round() as i32;
        let work = safe_work_area(monitor, physical(4));
        let width = physical(config.width.clamp(480, 1400)).min(work.right - work.left);
        let height = physical(config.height.clamp(250, 900)).min(work.bottom - work.top);
        let screen_center = (monitor.bounds.left + monitor.bounds.right) / 2;
        let left = (screen_center - width / 2).clamp(work.left, work.right - width);
        window.set_position(PhysicalPosition::new(left, work.top))?;
        window.set_size(PhysicalSize::new(width as u32, height as u32))?;
        let hwnd = window.hwnd()?.0 as HWND;
        // Clear any region from a reused window before it becomes visible.
        if unsafe { SetWindowRgn(hwnd, null_mut(), 0) } == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            SetWindowLongPtrW(
                hwnd,
                GWL_STYLE,
                ((style | WS_POPUP) & !(WS_CAPTION | WS_THICKFRAME | WS_SYSMENU)) as isize,
            );
            let styles = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            SetWindowLongPtrW(
                hwnd,
                GWL_EXSTYLE,
                ((styles | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) & !WS_EX_APPWINDOW) as isize,
            );
            if SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                left,
                work.top,
                width,
                height,
                SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
            ) == 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
        }
        signals.hwnd.store(hwnd as isize, Relaxed);
        phase(&window, "shown")?;
        log("activated");
        Ok(())
    }

    fn post(
        app: &AppHandle,
        signals: &Arc<Signals>,
        action: impl FnOnce(&AppHandle, &Arc<Signals>) + Send + 'static,
    ) {
        let handle = app.clone();
        let signals = signals.clone();
        let _ = app.run_on_main_thread(move || {
            if !signals.stop.load(Relaxed) {
                action(&handle, &signals);
            }
        });
    }

    fn detect(
        app: AppHandle,
        signals: Arc<Signals>,
        config: IslandConfig,
        clipboard: Arc<Mutex<std::collections::VecDeque<String>>>,
        has_window: bool,
    ) {
        log("activation listener started");
        let shortcut = config.shortcut
            && unsafe {
                RegisterHotKey(
                    null_mut(),
                    1,
                    MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
                    u32::from(b'I'),
                )
            } != 0;
        if config.shortcut && !shortcut {
            eprintln!("[Refract Island] Ctrl+Alt+I could not be registered");
        }
        let mut next_clipboard = Instant::now();
        let mut clipboard_sequence = crate::island_desktop::clipboard_sequence();
        let mut armed = None;
        let mut outside = None;
        let mut closing = None;
        let mut forced = false;
        let mut display: Option<Monitor> = None;
        let mut hidden_since = has_window.then(Instant::now);
        let mut latch = false;
        let mut cached_monitor = (null_mut(), None);
        let mut refresh_monitor = Instant::now();
        while !signals.stop.load(Relaxed) {
            let now = Instant::now();
            if config.clipboard && now >= next_clipboard {
                next_clipboard = now + Duration::from_millis(240);
                let sequence = crate::island_desktop::clipboard_sequence();
                if sequence != clipboard_sequence {
                    clipboard_sequence = sequence;
                    if let Some(text) = crate::island_desktop::clipboard_text() {
                        if let Ok(mut history) = clipboard.lock() {
                            history.retain(|item| item != &text);
                            history.push_front(text);
                            history.truncate(24);
                        }
                    }
                }
            }
            let mut point = POINT::default();
            if unsafe { GetCursorPos(&mut point) } == 0 {
                thread::park_timeout(Duration::from_millis(120));
                continue;
            }
            let mut hotkey = false;
            if shortcut {
                let mut message = MSG::default();
                hotkey = unsafe {
                    PeekMessageW(&mut message, null_mut(), WM_HOTKEY, WM_HOTKEY, PM_REMOVE)
                } != 0;
            }
            let hwnd = signals.hwnd.load(Relaxed) as HWND;
            if let Some(current) = display.as_ref() {
                let mut rect = RECT::default();
                let inside = !hwnd.is_null()
                    && unsafe { GetWindowRect(hwnd, &mut rect) } != 0
                    && contains(rect, point)
                    && unsafe {
                        let hovered = WindowFromPoint(point);
                        hovered == hwnd || IsChild(hwnd, hovered) != 0
                    };
                let unavailable = unsafe {
                    MonitorFromPoint(
                        POINT {
                            x: current.bounds.left,
                            y: current.bounds.top,
                        },
                        MONITOR_DEFAULTTONULL,
                    )
                }
                .is_null();
                let dismiss = signals.dismiss.swap(false, Relaxed)
                    || hotkey
                    || unavailable
                    || blocked(&config, current, hwnd);
                if dismiss {
                    forced = true;
                    signals.pinned.store(false, Relaxed);
                    signals.interacting.store(false, Relaxed);
                }
                let occupied = inside
                    || signals.pinned.load(Relaxed)
                    || signals.interacting.load(Relaxed)
                    || (hwnd.is_null()
                        && now.duration_since(armed.unwrap_or(now)) < Duration::from_secs(2));
                if forced || !occupied {
                    let start = *outside.get_or_insert(now);
                    if dismiss
                        || now.duration_since(start)
                            >= Duration::from_millis(config.dismissal_delay.min(5000))
                    {
                        if closing.is_none() {
                            closing = Some(now);
                            post(&app, &signals, |app, _| {
                                if let Some(window) = app.get_webview_window(LABEL) {
                                    let _ = phase(&window, "closing");
                                }
                            });
                        }
                    }
                } else if closing.take().is_some() {
                    outside = None;
                    post(&app, &signals, |app, _| {
                        if let Some(window) = app.get_webview_window(LABEL) {
                            let _ = phase(&window, "shown");
                        }
                    });
                } else {
                    outside = None;
                }
                if closing.is_some_and(|start| {
                    now.duration_since(start) >= Duration::from_millis(config.animation.min(600))
                }) {
                    post(&app, &signals, |app, signals| {
                        signals.hwnd.store(0, Relaxed);
                        if let Some(window) = app.get_webview_window(LABEL) {
                            let _ = hide(&window);
                        }
                        log("dismissed");
                    });
                    display = None;
                    hidden_since = Some(now);
                    closing = None;
                    forced = false;
                    outside = None;
                    armed = None;
                    latch = true;
                }
            } else {
                if hidden_since
                    .is_some_and(|since| now.duration_since(since) >= Duration::from_secs(10))
                {
                    hidden_since = None;
                    post(&app, &signals, |app, _| {
                        if let Some(window) = app.get_webview_window(LABEL) {
                            match window.destroy() {
                                Ok(()) => log("idle window released"),
                                Err(error) => eprintln!("[Refract Island] {error}"),
                            }
                        }
                    });
                }
                let monitor = unsafe { MonitorFromPoint(point, MONITOR_DEFAULTTONULL) };
                if cached_monitor.0 != monitor || hotkey || now >= refresh_monitor {
                    refresh_monitor = now + Duration::from_secs(1);
                    cached_monitor = (monitor, monitor_info(monitor));
                }
                if let Some(info) = &cached_monitor.1 {
                    let screen = info.bounds;
                    let relative =
                        (point.x - screen.left) * 100 / (screen.right - screen.left).max(1);
                    let region = match config.region.as_str() {
                        "left" => relative < 25,
                        "right" => relative >= 75,
                        "full" => true,
                        _ => (30..70).contains(&relative),
                    };
                    let at_edge = point.y == screen.top && info.work.top == screen.top && region;
                    if !at_edge {
                        armed = None;
                        latch = false;
                    }
                    let selected = config.monitor.is_empty() || config.monitor == info.id;
                    let mouse_down = at_edge
                        && unsafe {
                            GetAsyncKeyState(VK_LBUTTON as i32) < 0
                                || GetAsyncKeyState(VK_RBUTTON as i32) < 0
                        };
                    if selected
                        && (hotkey || (at_edge && !latch && !mouse_down))
                        && !blocked(&config, info, hwnd)
                    {
                        let start = *armed.get_or_insert_with(|| {
                            log("activation armed");
                            now
                        });
                        if hotkey
                            || now.duration_since(start)
                                >= Duration::from_millis(config.activation_delay.min(3000))
                        {
                            if !hotkey && auto_hide_bar(info.bounds, ABE_TOP) {
                                log("top edge reserved by a Windows auto-hide bar");
                                latch = true;
                                armed = None;
                                continue;
                            }
                            signals.pinned.store(hotkey, Relaxed);
                            let target = info.clone();
                            let config = config.clone();
                            post(&app, &signals, move |app, signals| {
                                if let Err(error) = show(app, &target, &config, signals) {
                                    eprintln!("[Refract Island] {error}");
                                    signals.dismiss.store(true, Relaxed);
                                }
                            });
                            hidden_since = None;
                            display = Some(info.clone());
                            armed = Some(now);
                        }
                    } else {
                        armed = None;
                    }
                }
            }
            thread::park_timeout(Duration::from_millis(
                if display.is_some() || armed.is_some() {
                    32
                } else {
                    80
                },
            ));
        }
        if shortcut {
            unsafe { UnregisterHotKey(null_mut(), 1) };
        }
    }

    pub fn configure(app: &AppHandle, config: IslandConfig) -> Result<(), String> {
        let state = app.state::<Island>();
        let mut worker = state.worker.lock().map_err(|error| error.to_string())?;
        if worker
            .as_ref()
            .is_some_and(|worker| worker.config == config)
        {
            return Ok(());
        }
        worker.take();
        let has_window = app.get_webview_window(LABEL).is_some();
        if let Some(window) = app.get_webview_window(LABEL) {
            if config.enabled {
                let _ = hide(&window);
            } else {
                window.destroy().map_err(|error| error.to_string())?;
                log("window destroyed");
            }
        }
        if !config.enabled {
            if let Ok(mut shelf) = state.shelf.lock() {
                shelf.clear();
            }
        }
        if !config.enabled || !config.clipboard {
            if let Ok(mut history) = state.clipboard.lock() {
                history.clear();
            }
        }
        if config.enabled {
            let clipboard = state.clipboard.clone();
            let signals = Arc::new(Signals::default());
            let worker_signals = signals.clone();
            let handle = app.clone();
            let worker_config = config.clone();
            let thread = thread::Builder::new()
                .name("refract-island".into())
                .stack_size(128 * 1024)
                .spawn(move || detect(handle, worker_signals, worker_config, clipboard, has_window))
                .map_err(|error| error.to_string())?;
            *worker = Some(Worker {
                signals,
                thread: Some(thread),
                config,
            });
        }
        Ok(())
    }

    pub fn shutdown(app: &AppHandle) {
        if let Ok(mut worker) = app.state::<Island>().worker.lock() {
            worker.take();
        }
        if let Some(window) = app.get_webview_window(LABEL) {
            let _ = window.destroy();
        }
    }

    pub fn prepare_capture(window: &WebviewWindow) -> Result<(), String> {
        let state = window.state::<Island>();
        let worker = state.worker.lock().map_err(|error| error.to_string())?;
        if let Some(worker) = worker.as_ref() {
            worker.signals.hwnd.store(0, Relaxed);
            hide(window).map_err(|error| error.to_string())?;
            let previous = worker.signals.previous.load(Relaxed) as HWND;
            if !previous.is_null() && unsafe { IsWindow(previous) } != 0 {
                unsafe {
                    SetForegroundWindow(previous);
                }
            }
            worker.signals.dismiss.store(true, Relaxed);
            if let Some(thread) = &worker.thread {
                thread.thread().unpark();
            }
        }
        Ok(())
    }

    pub fn clipboard(window: &WebviewWindow, clear: bool) -> Result<Vec<String>, String> {
        let state = window.state::<Island>();
        let mut items = state.clipboard.lock().map_err(|error| error.to_string())?;
        if clear {
            items.clear();
        }
        Ok(items.iter().cloned().collect())
    }

    pub fn shelf(
        window: &WebviewWindow,
        paths: Option<Vec<String>>,
    ) -> Result<Vec<String>, String> {
        let state = window.state::<Island>();
        let mut shelf = state.shelf.lock().map_err(|error| error.to_string())?;
        if let Some(paths) = paths {
            *shelf = paths
                .into_iter()
                .filter(|path| std::path::Path::new(path).is_absolute())
                .take(40)
                .collect();
        }
        Ok(shelf.clone())
    }

    pub fn status(window: &WebviewWindow) -> Result<(bool, bool), String> {
        if window.label() != LABEL {
            return Err("Island window required".into());
        }
        let state = window.state::<Island>();
        let worker = state.worker.lock().map_err(|error| error.to_string())?;
        Ok(worker.as_ref().map_or((false, false), |worker| {
            (
                worker.signals.hwnd.load(Relaxed) != 0,
                worker.signals.pinned.load(Relaxed),
            )
        }))
    }

    pub fn interaction(window: &WebviewWindow, kind: &str, active: bool) -> Result<(), String> {
        if window.label() != LABEL {
            return Err("Island window required".into());
        }
        let state = window.state::<Island>();
        let worker = state.worker.lock().map_err(|error| error.to_string())?;
        let Some(worker) = worker.as_ref() else {
            return Ok(());
        };
        match kind {
            "pin" => worker.signals.pinned.store(active, Relaxed),
            "control" => worker.signals.interacting.store(active, Relaxed),
            "dismiss" => worker.signals.dismiss.store(true, Relaxed),
            "focus" => {
                let hwnd = window.hwnd().map_err(|error| error.to_string())?.0 as HWND;
                unsafe {
                    SetForegroundWindow(hwnd);
                }
                window.set_focus().map_err(|error| error.to_string())?;
            }
            _ => return Err("Unknown Island interaction".into()),
        }
        if let Some(thread) = &worker.thread {
            thread.thread().unpark();
        }
        Ok(())
    }
}

#[cfg(windows)]
pub use platform::{Island, drag_event, shutdown};

#[tauri::command]
pub fn island_displays() -> Vec<Display> {
    #[cfg(windows)]
    return platform::displays();
    #[cfg(not(windows))]
    Vec::new()
}

#[tauri::command]
pub fn island_configure(window: tauri::WebviewWindow, config: IslandConfig) -> Result<(), String> {
    use tauri::Manager;
    if window.label() != "main" {
        return Err("Player window required".into());
    }
    #[cfg(windows)]
    return platform::configure(window.app_handle(), config);
    #[cfg(not(windows))]
    Err("Refract Island requires Windows".into())
}

#[tauri::command]
pub fn island_interaction(
    window: tauri::WebviewWindow,
    kind: String,
    active: bool,
) -> Result<(), String> {
    #[cfg(windows)]
    return platform::interaction(&window, &kind, active);
    #[cfg(not(windows))]
    Err("Refract Island requires Windows".into())
}

#[tauri::command]
pub fn island_status(window: tauri::WebviewWindow) -> Result<(bool, bool), String> {
    #[cfg(windows)]
    return platform::status(&window);
    #[cfg(not(windows))]
    Ok((false, false))
}
fn check_island(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == "refract-island" {
        Ok(())
    } else {
        Err("Island window required".into())
    }
}

#[tauri::command]
pub fn island_desktop_action(
    window: tauri::WebviewWindow,
    action: String,
    text: Option<String>,
    id: Option<isize>,
    volume: Option<f32>,
    mute: Option<bool>,
    paths: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    check_island(&window)?;
    #[cfg(windows)]
    {
        use crate::{island_audio as audio, island_desktop as desktop};
        fn json(value: impl Serialize) -> Result<serde_json::Value, String> {
            serde_json::to_value(value).map_err(|error| error.to_string())
        }
        match action.as_str() {
            "running" => json(desktop::running_apps()),
            "shelf" => json(platform::shelf(&window, paths)?),
            "system" => json(desktop::system_sample()?),
            "clipboard" | "clearClipboard" => {
                json(platform::clipboard(&window, action == "clearClipboard")?)
            }
            "mixer" | "master" => {
                json(audio::mixer(action == "mixer").map_err(|error| error.to_string())?)
            }
            "adjust" => json(audio::adjust(text, volume, mute).map_err(|error| error.to_string())?),
            "copy" => json(desktop::write_clipboard(
                window.hwnd().map_err(|error| error.to_string())?.0 as _,
                text.as_deref().unwrap_or_default(),
            )?),
            "open" => json(desktop::open(text.as_deref().ok_or("File required")?)?),
            "switch" => {
                desktop::switch(id.ok_or("Window required")?)?;
                platform::interaction(&window, "dismiss", true)?;
                json(())
            }
            "settings" | "sound" | "bluetooth" | "display" => {
                desktop::open(&format!(
                    "ms-settings:{}",
                    if action == "settings" { "" } else { &action }
                ))?;
                platform::interaction(&window, "dismiss", true)?;
                json(())
            }
            "region" | "screenshot" | "record" => {
                platform::prepare_capture(&window)?;
                json(desktop::send_keys(&action)?)
            }
            _ => Err("Unknown desktop action.".into()),
        }
    }
    #[cfg(not(windows))]
    Err("Refract Island requires Windows".into())
}

#[tauri::command]
pub async fn island_search(
    window: tauri::WebviewWindow,
    query: String,
) -> Result<serde_json::Value, String> {
    check_island(&window)?;
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        serde_json::to_value(crate::island_desktop::search_apps(&query))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string());
    #[cfg(not(windows))]
    Err("Refract Island requires Windows".into())
}

#[tauri::command]
pub async fn island_icon(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<Option<String>, String> {
    check_island(&window)?;
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        use windows::Win32::System::Com::{
            COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize,
        };
        let initialized = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        let result = crate::island_desktop::app_icon(std::path::Path::new(&path));
        if initialized {
            unsafe {
                CoUninitialize();
            }
        }
        result
    })
    .await
    .map_err(|error| error.to_string());
    #[cfg(not(windows))]
    Err("Refract Island requires Windows".into())
}
