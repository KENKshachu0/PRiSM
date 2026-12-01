//! Native Win32 desktop automation, multi-monitor JPEG capture, and
//! Windows Job Object game process tree management.
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use jpeg_encoder::{ColorType, Encoder};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

/// Retry quickly once, then back off to avoid a crash loop hammering the machine.
struct RestartBackoff {
    next: Option<std::time::Instant>,
    healthy_since: Option<std::time::Instant>,
    delay: u64,
}
impl RestartBackoff {
    fn new() -> Self { Self { next: None, healthy_since: None, delay: 2 } }
    fn due(&mut self, now: std::time::Instant, running: bool) -> bool {
        if running {
            let since = *self.healthy_since.get_or_insert(now);
            if now.duration_since(since).as_secs() >= 60 { self.delay = 2; }
            self.next = None;
            return false;
        }
        self.healthy_since = None;
        let next = *self.next.get_or_insert(now + std::time::Duration::from_secs(self.delay));
        if now < next { return false; }
        self.delay = (self.delay * 2).min(60);
        self.next = Some(now + std::time::Duration::from_secs(self.delay));
        true
    }
}

/// Keep base64 payload comfortably under Cloudflare Durable Object's 1 MiB WebSocket limit.
pub const MAX_SCREENSHOT_BYTES: usize = 700 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WindowCandidate {
    hwnd: isize,
    area: i64,
    unowned: bool,
    is_console: bool,
    minimized: bool,
}

fn is_taskbar_class(class_name: &str) -> bool {
    class_name.eq_ignore_ascii_case("Shell_TrayWnd")
        || class_name.eq_ignore_ascii_case("Shell_SecondaryTrayWnd")
}

fn is_desktop_class(class_name: &str) -> bool {
    class_name.eq_ignore_ascii_case("Progman") || class_name.eq_ignore_ascii_case("WorkerW")
}

fn is_shell_or_taskbar_class(class_name: &str) -> bool {
    is_taskbar_class(class_name) || is_desktop_class(class_name)
}

fn is_console_class(class_name: &str) -> bool {
    class_name.eq_ignore_ascii_case("ConsoleWindowClass")
        || class_name.eq_ignore_ascii_case("PseudoConsoleWindow")
}

/// Prefer visible non-console, unowned, largest-area windows (the game surface over daemon consoles or splash boxes).
fn select_best_window(candidates: &[WindowCandidate]) -> Option<WindowCandidate> {
    candidates
        .iter()
        .copied()
        .max_by_key(|c| (!c.is_console, !c.minimized, c.unowned, c.area))
}

#[derive(Debug, PartialEq, Eq)]
pub enum LaunchSpec {
    Exe { app: PathBuf, cmdline: String, cwd: PathBuf },
    Batch { script: PathBuf, cwd: PathBuf },
}

/// Validate that `raw_path` is an existing local absolute `.exe`, `.bat`, or `.cmd`
/// file (no UNC shares, no shell metacharacters for batch scripts).
pub fn validate_launch_path(raw_path: &str) -> Result<LaunchSpec, String> {
    let path = Path::new(raw_path);
    let mut comps = path.components();
    let has_local_drive = match comps.next() {
        Some(Component::Prefix(prefix)) => matches!(
            prefix.kind(),
            std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)
        ),
        _ => false,
    };
    if !has_local_drive || !path.is_absolute() || !path.is_file() {
        return Err("目标必须是本机已安装的文件".to_string());
    }
    let cwd = path
        .parent()
        .ok_or_else(|| "目标路径缺少所在目录".to_string())?
        .to_path_buf();
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "exe" => Ok(LaunchSpec::Exe {
            app: path.to_path_buf(),
            cmdline: format!("\"{}\"", path.display()),
            cwd,
        }),
        "bat" | "cmd" => {
            if raw_path
                .chars()
                .any(|c| matches!(c, '%' | '!' | '"' | '&' | '|' | '<' | '>' | '^' | '\r' | '\n'))
            {
                return Err("批处理路径包含不允许的字符".to_string());
            }
            Ok(LaunchSpec::Batch {
                script: path.to_path_buf(),
                cwd,
            })
        }
        _ => Err("仅支持 EXE、BAT 和 CMD 文件".to_string()),
    }
}

/// Downscale an RGB24 buffer using a simple box/nearest filter to fit inside `max_w x max_h`.
fn downscale_rgb(src: &[u8], w: usize, h: usize, max_w: usize, max_h: usize) -> (Vec<u8>, usize, usize) {
    if w <= max_w && h <= max_h {
        return (src.to_vec(), w, h);
    }
    let scale = (max_w as f64 / w as f64).min(max_h as f64 / h as f64);
    let nw = ((w as f64 * scale).round() as usize).max(1);
    let nh = ((h as f64 * scale).round() as usize).max(1);
    let mut out = vec![0u8; nw * nh * 3];
    for y in 0..nh {
        let sy = (y * h) / nh;
        for x in 0..nw {
            let sx = (x * w) / nw;
            let si = (sy * w + sx) * 3;
            let di = (y * nw + x) * 3;
            out[di] = src[si];
            out[di + 1] = src[si + 1];
            out[di + 2] = src[si + 2];
        }
    }
    (out, nw, nh)
}

/// Encode an RGB24 buffer to JPEG, stepping down quality and resolution if needed
/// to stay below `MAX_SCREENSHOT_BYTES`.
pub fn encode_bounded_jpeg(rgb: &[u8], width: usize, height: usize) -> Result<String, String> {
    for quality in [75u8, 55, 38] {
        let mut buf = Vec::new();
        let encoder = Encoder::new(&mut buf, quality);
        encoder
            .encode(rgb, width as u16, height as u16, ColorType::Rgb)
            .map_err(|e| format!("JPEG 编码失败: {e}"))?;
        if buf.len() <= MAX_SCREENSHOT_BYTES {
            return Ok(BASE64.encode(&buf));
        }
    }
    for (max_w, max_h, quality) in [(1920, 1080, 60u8), (1280, 720, 50u8)] {
        let (scaled, nw, nh) = downscale_rgb(rgb, width, height, max_w, max_h);
        let mut buf = Vec::new();
        let encoder = Encoder::new(&mut buf, quality);
        encoder
            .encode(&scaled, nw as u16, nh as u16, ColorType::Rgb)
            .map_err(|e| format!("JPEG 编码失败: {e}"))?;
        if buf.len() <= MAX_SCREENSHOT_BYTES {
            return Ok(BASE64.encode(&buf));
        }
    }
    Err("截图体积超出传输上限".to_string())
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::collections::HashSet;
    use std::ffi::OsStr;
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::sync::{Arc, Condvar, Mutex, Once};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{
        BOOL, CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_ALREADY_EXISTS,
        ERROR_MORE_DATA, GetLastError, HANDLE, HWND, LPARAM, RECT,
    };
    use windows::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleBitmap,
        CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject, EnumDisplayMonitors, GetDC,
        GetDIBits, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW, ROP_CODE, ReleaseDC, SRCCOPY,
        SelectObject,
    };
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_PROCESS_ID_LIST,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
        JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
    use windows::Win32::System::Threading::{
        AttachThreadInput, CREATE_NO_WINDOW, CREATE_SUSPENDED, CreateMutexW, CreateProcessW,
        GetCurrentProcess, GetCurrentThreadId, PROCESS_INFORMATION, ResumeThread, STARTUPINFOW,
        TerminateProcess,
    };
    use windows::Win32::UI::HiDpi::{
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_0, INPUT_KEYBOARD, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, SendInput, VIRTUAL_KEY, VK_MENU,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        ASFW_ANY, AllowSetForegroundWindow, EnumWindows, GA_ROOTOWNER, GW_OWNER, GWL_EXSTYLE,
        GetAncestor, GetClassNameW, GetForegroundWindow, GetShellWindow, GetSystemMetrics,
        GetWindow, GetWindowLongW, GetWindowRect, GetWindowThreadProcessId, HWND_TOP,
        IsHungAppWindow, IsIconic, IsWindow, IsWindowVisible, MONITORINFOF_PRIMARY, MSG,
        PM_NOREMOVE, PeekMessageW, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN, SW_RESTORE, SWP_ASYNCWINDOWPOS, SWP_NOMOVE, SWP_NOSIZE,
        SetForegroundWindow, SetProcessDPIAware, SetWindowPos, ShowWindowAsync, SwitchToThisWindow,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };
    use windows::core::{PCWSTR, PWSTR};

    static DPI_INIT: Once = Once::new();

    /// Switch the process to Per-Monitor DPI Awareness V2 so `GetSystemMetrics` and
    /// `EnumDisplayMonitors` report true physical pixels instead of scaled logical sizes.
    pub fn enable_dpi_awareness() {
        DPI_INIT.call_once(|| unsafe {
            if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).is_err() {
                let _ = SetProcessDPIAware();
            }
        });
    }

    #[derive(Debug, Clone)]
    struct MonitorRect {
        name: String,
        primary: bool,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
    }

    unsafe extern "system" fn enum_monitor_cb(
        hmon: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let list = unsafe { &mut *(data.0 as *mut Vec<MonitorRect>) };
        let mut info: MONITORINFOEXW = unsafe { zeroed() };
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if unsafe { GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _).as_bool() } {
            let rc = info.monitorInfo.rcMonitor;
            let w = rc.right - rc.left;
            let h = rc.bottom - rc.top;
            if w > 0 && h > 0 {
                let nul = info
                    .szDevice
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(info.szDevice.len());
                let name = String::from_utf16_lossy(&info.szDevice[..nul]);
                let primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
                list.push(MonitorRect {
                    name,
                    primary,
                    x: rc.left,
                    y: rc.top,
                    width: w,
                    height: h,
                });
            }
        }
        BOOL(1)
    }

    fn enumerate_monitors() -> Vec<MonitorRect> {
        enable_dpi_awareness();
        let mut list: Vec<MonitorRect> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(
                HDC::default(),
                None,
                Some(enum_monitor_cb),
                LPARAM(&mut list as *mut Vec<MonitorRect> as isize),
            );
        }
        // Primary monitor first, then left-to-right, top-to-bottom.
        list.sort_by(|a, b| {
            b.primary
                .cmp(&a.primary)
                .then_with(|| a.x.cmp(&b.x))
                .then_with(|| a.y.cmp(&b.y))
        });
        list
    }

    const FOCUS_WATCH_TIMEOUT: Duration = Duration::from_secs(30);
    const FOCUS_POLL_INTERVAL: Duration = Duration::from_millis(150);
    const FOCUS_STABLE_DURATION: Duration = Duration::from_secs(3);
    const MAX_ACTIVATE_ATTEMPTS: u32 = 20;

    struct OwnedJobHandle(HANDLE);
    unsafe impl Send for OwnedJobHandle {}
    impl Drop for OwnedJobHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe { let _ = CloseHandle(self.0); }
            }
        }
    }

    /// Ensure the calling thread owns a Win32 message queue before using `AttachThreadInput`.
    fn ensure_message_queue() {
        let mut msg: MSG = unsafe { zeroed() };
        unsafe {
            let _ = PeekMessageW(&mut msg, HWND(0), 0, 0, PM_NOREMOVE);
        }
    }

    fn window_class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, &mut buf) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn window_pid(hwnd: HWND) -> u32 {
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        pid
    }

    pub(super) fn job_process_ids(job: HANDLE) -> Result<HashSet<u32>, String> {
        let header_words = size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>().div_ceil(size_of::<usize>());
        let mut cap = 32usize;
        for _ in 0..3 {
            let mut buf = vec![0usize; header_words + cap];
            let byte_len = (buf.len() * size_of::<usize>()) as u32;
            let res = unsafe {
                QueryInformationJobObject(
                    job,
                    JobObjectBasicProcessIdList,
                    buf.as_mut_ptr() as *mut _,
                    byte_len,
                    None,
                )
            };
            match res {
                Ok(()) => {
                    let list_ptr = buf.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST;
                    let count = unsafe { (*list_ptr).NumberOfProcessIdsInList } as usize;
                    let list_base = unsafe { std::ptr::addr_of!((*list_ptr).ProcessIdList) as *const usize };
                    let max_entries = unsafe { buf.as_ptr().add(buf.len()).offset_from(list_base) }.max(0) as usize;
                    let take = count.min(max_entries);
                    let mut pids = HashSet::with_capacity(take);
                    for i in 0..take {
                        let pid = unsafe { *list_base.add(i) } as u32;
                        if pid != 0 {
                            pids.insert(pid);
                        }
                    }
                    return Ok(pids);
                }
                Err(e) => {
                    if unsafe { GetLastError() } == ERROR_MORE_DATA {
                        let list_ptr = buf.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST;
                        let assigned = unsafe { (*list_ptr).NumberOfAssignedProcesses } as usize;
                        cap = assigned.max(cap * 2);
                        continue;
                    }
                    return Err(format!("读取游戏进程列表失败: {e}"));
                }
            }
        }
        Err("游戏进程列表超出缓冲区上限".to_string())
    }

    struct EnumState<'a> {
        pids: &'a HashSet<u32>,
        candidates: Vec<WindowCandidate>,
    }

    unsafe extern "system" fn enum_job_windows(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = unsafe { &mut *(lparam.0 as *mut EnumState<'_>) };
        let pid = window_pid(hwnd);
        if !state.pids.contains(&pid) {
            return BOOL(1);
        }
        if unsafe { !IsWindowVisible(hwnd).as_bool() } {
            return BOOL(1);
        }
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if (ex_style & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0)) != 0 {
            return BOOL(1);
        }
        let minimized = unsafe { IsIconic(hwnd).as_bool() };
        let area = if minimized {
            0
        } else {
            let mut rect = RECT::default();
            if unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
                return BOOL(1);
            }
            let w = (rect.right - rect.left) as i64;
            let h = (rect.bottom - rect.top) as i64;
            if w < 64 || h < 64 {
                return BOOL(1);
            }
            w * h
        };
        let unowned = unsafe { GetWindow(hwnd, GW_OWNER) }.0 == 0;
        let is_console = is_console_class(&window_class_name(hwnd));
        state.candidates.push(WindowCandidate {
            hwnd: hwnd.0,
            area,
            unowned,
            is_console,
            minimized,
        });
        BOOL(1)
    }

    fn find_job_main_window(pids: &HashSet<u32>) -> Option<WindowCandidate> {
        if pids.is_empty() {
            return None;
        }
        let mut state = EnumState {
            pids,
            candidates: Vec::new(),
        };
        let ptr = &mut state as *mut EnumState<'_>;
        let _ = unsafe { EnumWindows(Some(enum_job_windows), LPARAM(ptr as isize)) };
        select_best_window(&state.candidates)
    }

    fn grant_foreground_permission() {
        ensure_message_queue();
        let fg = unsafe { GetForegroundWindow() };
        if fg.0 != 0 && unsafe { !IsHungAppWindow(fg).as_bool() } {
            let fg_tid = unsafe { GetWindowThreadProcessId(fg, None) };
            let cur_tid = unsafe { GetCurrentThreadId() };
            let attached = if fg_tid != 0 && fg_tid != cur_tid {
                unsafe { AttachThreadInput(cur_tid, fg_tid, true).as_bool() }
            } else {
                false
            };
            let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
            if attached {
                unsafe { let _ = AttachThreadInput(cur_tid, fg_tid, false); }
            }
        } else {
            let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
        }
    }

    fn activate_window(target: HWND, allow_alt_fallback: bool) -> bool {
        if target.0 == 0 || unsafe { !IsWindow(target).as_bool() } {
            return false;
        }
        if unsafe { GetForegroundWindow() } == target {
            return true;
        }
        if unsafe { IsIconic(target).as_bool() } {
            unsafe { let _ = ShowWindowAsync(target, SW_RESTORE); }
        }

        // Stage 1: Direct activation when foreground lock allows it.
        let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
        let _ = unsafe { SetForegroundWindow(target) };
        if unsafe { GetForegroundWindow() } == target {
            return true;
        }

        // Stage 2: Borrow foreground thread input queue while skipping hung windows.
        ensure_message_queue();
        let fg = unsafe { GetForegroundWindow() };
        let cur_tid = unsafe { GetCurrentThreadId() };
        let fg_tid = if fg.0 != 0 && unsafe { !IsHungAppWindow(fg).as_bool() } {
            unsafe { GetWindowThreadProcessId(fg, None) }
        } else {
            0
        };
        let target_tid = if unsafe { !IsHungAppWindow(target).as_bool() } {
            unsafe { GetWindowThreadProcessId(target, None) }
        } else {
            0
        };
        let attached_fg = if fg_tid != 0 && fg_tid != cur_tid {
            unsafe { AttachThreadInput(cur_tid, fg_tid, true).as_bool() }
        } else {
            false
        };
        let attached_target = if target_tid != 0 && target_tid != cur_tid && target_tid != fg_tid {
            unsafe { AttachThreadInput(cur_tid, target_tid, true).as_bool() }
        } else {
            false
        };
        let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
        let _ = unsafe {
            SetWindowPos(
                target,
                HWND_TOP,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_ASYNCWINDOWPOS,
            )
        };
        let _ = unsafe { SetForegroundWindow(target) };
        if attached_target {
            unsafe { let _ = AttachThreadInput(cur_tid, target_tid, false); }
        }
        if attached_fg {
            unsafe { let _ = AttachThreadInput(cur_tid, fg_tid, false); }
        }
        if unsafe { GetForegroundWindow() } == target {
            return true;
        }

        // Stage 3: Shell switch fallback.
        unsafe { SwitchToThisWindow(target, true); }
        if unsafe { GetForegroundWindow() } == target {
            return true;
        }

        // Stage 4: Last-resort VK_MENU down/activate/up to clear foreground lock without leaving menu focus on target.
        if allow_alt_fallback && emit_key(VK_MENU.0, 0, KEYEVENTF_EXTENDEDKEY).is_ok() {
            let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
            let _ = unsafe { SetForegroundWindow(target) };
            let _ = emit_key(VK_MENU.0, 0, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP);
        }
        unsafe { GetForegroundWindow() == target }
    }

    fn clear_taskbar_focus() {
        let fg = unsafe { GetForegroundWindow() };
        if fg.0 != 0 && is_taskbar_class(&window_class_name(fg)) {
            let shell = unsafe { GetShellWindow() };
            if shell.0 != 0 {
                let _ = activate_window(shell, false);
            }
        }
    }

    /// Move foreground to the desktop before terminating a foreground game so Windows does not
    /// fall back to `Shell_TrayWnd` and place keyboard focus on the Start button.
    fn prepare_foreground_for_teardown(job: HANDLE) {
        let fg = unsafe { GetForegroundWindow() };
        if fg.0 == 0 {
            return;
        }
        let fg_is_taskbar = is_taskbar_class(&window_class_name(fg));
        let fg_in_job = !fg_is_taskbar
            && job_process_ids(job)
                .map(|pids| pids.contains(&window_pid(fg)))
                .unwrap_or(false);
        if fg_is_taskbar || fg_in_job {
            let shell = unsafe { GetShellWindow() };
            if shell.0 != 0 {
                let _ = activate_window(shell, false);
            }
        }
    }

    fn wait_or_cancelled(cancel: &(Mutex<bool>, Condvar), duration: Duration) -> bool {
        let (lock, cvar) = cancel;
        let Ok(guard) = lock.lock() else {
            return true;
        };
        if *guard {
            return true;
        }
        let Ok((guard, _)) = cvar.wait_timeout(guard, duration) else {
            return true;
        };
        *guard
    }

    fn focus_watcher_loop(dup_job: OwnedJobHandle, cancel: Arc<(Mutex<bool>, Condvar)>) {
        ensure_message_queue();
        let deadline = Instant::now() + FOCUS_WATCH_TIMEOUT;
        let mut last_target: Option<isize> = None;
        let mut attempts_for_hwnd: u32 = 0;
        let mut logged_activation = false;
        let mut activated_non_console = false;
        let mut stable_since: Option<Instant> = None;

        loop {
            if let Ok(stopped) = cancel.0.lock() {
                if *stopped {
                    break;
                }
            }
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let Ok(pids) = job_process_ids(dup_job.0) else {
                break;
            };
            if pids.is_empty() {
                break;
            }

            let best = find_job_main_window(&pids);
            let fg = unsafe { GetForegroundWindow() };
            match best {
                None => {
                    clear_taskbar_focus();
                }
                Some(win) => {
                    let target = HWND(win.hwnd);
                    let fg_matches = fg == target
                        || (fg.0 != 0 && unsafe { GetAncestor(fg, GA_ROOTOWNER) } == target);
                    if fg_matches {
                        attempts_for_hwnd = 0;
                        last_target = Some(win.hwnd);
                        if !win.is_console {
                            activated_non_console = true;
                        }
                        let since = *stable_since.get_or_insert(now);
                        if !win.is_console && now.duration_since(since) >= FOCUS_STABLE_DURATION {
                            break;
                        }
                    } else {
                        let fg_class = if fg.0 != 0 {
                            window_class_name(fg)
                        } else {
                            String::new()
                        };
                        if activated_non_console
                            && fg.0 != 0
                            && !is_shell_or_taskbar_class(&fg_class)
                            && !pids.contains(&window_pid(fg))
                        {
                            break;
                        }
                        stable_since = None;
                        if last_target != Some(win.hwnd) {
                            last_target = Some(win.hwnd);
                            attempts_for_hwnd = 0;
                            logged_activation = false;
                        }
                        if attempts_for_hwnd < MAX_ACTIVATE_ATTEMPTS {
                            let allow_alt = !win.is_console && attempts_for_hwnd == 2;
                            attempts_for_hwnd += 1;
                            if activate_window(target, allow_alt) {
                                if !logged_activation {
                                    ::log::info!(
                                        "已将新游戏窗口置为前台 (hwnd=0x{:x})",
                                        win.hwnd as usize
                                    );
                                    logged_activation = true;
                                }
                                if !win.is_console {
                                    activated_non_console = true;
                                }
                                stable_since = Some(Instant::now());
                            } else if attempts_for_hwnd == MAX_ACTIVATE_ATTEMPTS {
                                ::log::warn!(
                                    "未能将新游戏窗口置为前台 (hwnd=0x{:x})",
                                    win.hwnd as usize
                                );
                            }
                        }
                    }
                }
            }

            if wait_or_cancelled(&cancel, FOCUS_POLL_INTERVAL) {
                break;
            }
        }
    }

    struct FocusWatcher {
        cancel: Arc<(Mutex<bool>, Condvar)>,
        handle: Option<JoinHandle<()>>,
    }

    impl FocusWatcher {
        fn cancel(&mut self) {
            let (lock, cvar) = &*self.cancel;
            if let Ok(mut stopped) = lock.lock() {
                *stopped = true;
                cvar.notify_all();
            }
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    impl Drop for FocusWatcher {
        fn drop(&mut self) {
            self.cancel();
        }
    }

    fn spawn_focus_watcher(job: HANDLE) -> Option<FocusWatcher> {
        let mut dup = HANDLE::default();
        let cur = unsafe { GetCurrentProcess() };
        if let Err(e) = unsafe {
            DuplicateHandle(cur, job, cur, &mut dup, 0, false, DUPLICATE_SAME_ACCESS)
        } {
            ::log::warn!("复制游戏 Job 句柄以监控窗口焦点失败: {e}");
            return None;
        }
        let dup_job = OwnedJobHandle(dup);
        let cancel = Arc::new((Mutex::new(false), Condvar::new()));
        let thread_cancel = cancel.clone();
        let handle = std::thread::Builder::new()
            .name("prism-focus-watcher".to_string())
            .spawn(move || {
                focus_watcher_loop(dup_job, thread_cancel);
            })
            .ok()?;
        Some(FocusWatcher {
            cancel,
            handle: Some(handle),
        })
    }

    fn to_wide(s: impl AsRef<OsStr>) -> Vec<u16> {
        s.as_ref().encode_wide().chain(Some(0)).collect()
    }

    fn system_directory() -> Result<PathBuf, String> {
        let mut buf = [0u16; 260];
        let len = unsafe { GetSystemDirectoryW(Some(&mut buf)) } as usize;
        if len == 0 || len >= buf.len() {
            return Err("无法获取 Windows 系统目录".to_string());
        }
        Ok(PathBuf::from(String::from_utf16_lossy(&buf[..len])))
    }

    pub struct SingleInstance(HANDLE);

    impl SingleInstance {
        /// Acquire `Local\PRiSMLauncher`. Returns `Ok(None)` if another instance is already running.
        pub fn acquire() -> Result<Option<Self>, String> {
            let name = to_wide(r"Local\PRiSMLauncher");
            let handle = unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) }
                .map_err(|e| format!("创建单实例锁失败: {e}"))?;
            if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
                unsafe { let _ = CloseHandle(handle); }
                return Ok(None);
            }
            Ok(Some(Self(handle)))
        }
    }

    impl Drop for SingleInstance {
        fn drop(&mut self) {
            unsafe { let _ = CloseHandle(self.0); }
        }
    }

    /// Owns the currently running game process tree inside a Windows Job Object.
    pub struct Games {
        job: Option<HANDLE>,
        name: Option<String>,
        restart: RestartBackoff,
        focus_watcher: Option<FocusWatcher>,
    }

    // `HANDLE` is a kernel handle safe to send between threads when protected by a Mutex.
    unsafe impl Send for Games {}

    impl Games {
        pub fn new() -> Self {
            Self {
                job: None,
                name: None,
                restart: RestartBackoff::new(),
                focus_watcher: None,
            }
        }

        #[cfg(test)]
        pub(super) fn job_handle(&self) -> Option<HANDLE> {
            self.job
        }

        fn cancel_focus_watcher(&mut self) {
            if let Some(mut watcher) = self.focus_watcher.take() {
                watcher.cancel();
            }
        }

        fn active_processes(job: HANDLE) -> Result<u32, String> {
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
            let ok = unsafe {
                QueryInformationJobObject(
                    job,
                    JobObjectBasicAccountingInformation,
                    &mut info as *mut _ as *mut _,
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    None,
                )
            };
            if ok.is_ok() {
                Ok(info.ActiveProcesses)
            } else {
                Err("读取游戏进程树失败".into())
            }
        }

        pub fn current(&self) -> Option<String> {
            let job = self.job?;
            if Self::active_processes(job).ok()? > 0 {
                self.name.clone()
            } else {
                None
            }
        }

        /// Stop the owned tree, retaining its name so supervision can resume after maintenance.
        pub fn stop(&mut self) -> Result<(), String> {
            self.cancel_focus_watcher();
            if let Some(job) = self.job {
                prepare_foreground_for_teardown(job);
                unsafe { TerminateJobObject(job, 1) }.map_err(|e| format!("停止游戏失败: {e}"))?;
                let deadline = Instant::now() + Duration::from_secs(5);
                while Self::active_processes(job)? > 0 {
                    if Instant::now() >= deadline { return Err("游戏进程树尚未退出".into()); }
                    std::thread::sleep(Duration::from_millis(20));
                }
                unsafe { let _ = CloseHandle(job); }
                self.job = None;
                clear_taskbar_focus();
            }
            self.restart = RestartBackoff::new();
            Ok(())
        }

        pub fn switch(&mut self, name: &str, programs: &HashMap<String, String>) -> Result<(), String> {
            self.launch(name, programs)?;
            self.restart = RestartBackoff::new();
            Ok(())
        }

        /// Watch the entire job, so a batch wrapper exiting does not duplicate its child game.
        pub fn maintain(&mut self, now: Instant, programs: &HashMap<String, String>) -> Result<Option<String>, String> {
            let Some(name) = self.name.clone() else { return Ok(None) };
            if !programs.contains_key(&name) { return Ok(None); }
            let running = match self.job { Some(job) => Self::active_processes(job)? > 0, None => false };
            if !self.restart.due(now, running) { return Ok(None); }
            self.launch(&name, programs)?;
            Ok(Some(name))
        }

        fn launch(&mut self, name: &str, programs: &HashMap<String, String>) -> Result<(), String> {
            let raw_path = programs
                .get(name)
                .ok_or_else(|| "目标程序不在配置列表中".to_string())?;
            let spec = validate_launch_path(raw_path)?;
            let (app, cmdline, cwd) = match spec {
                LaunchSpec::Exe { app, cmdline, cwd } => (app, cmdline, cwd),
                LaunchSpec::Batch { script, cwd } => {
                    let cmd_exe = system_directory()?.join("cmd.exe");
                    let cmdline = format!("\"{}\" /d /s /c \"\"{}\"\"", cmd_exe.display(), script.display());
                    (cmd_exe, cmdline, cwd)
                }
            };

            let job = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
                .map_err(|e| format!("创建 Job Object 失败: {e}"))?;
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if let Err(e) = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const _,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            } {
                unsafe { let _ = CloseHandle(job); }
                return Err(format!("配置 Job Object 失败: {e}"));
            }

            let app_w = to_wide(&app);
            let mut cmd_w = to_wide(&cmdline);
            let cwd_w = to_wide(&cwd);
            let mut si: STARTUPINFOW = unsafe { zeroed() };
            si.cb = size_of::<STARTUPINFOW>() as u32;
            let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };

            let created = unsafe {
                CreateProcessW(
                    PCWSTR(app_w.as_ptr()),
                    PWSTR(cmd_w.as_mut_ptr()),
                    None,
                    None,
                    false,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW,
                    None,
                    PCWSTR(cwd_w.as_ptr()),
                    &si,
                    &mut pi,
                )
            };
            if let Err(e) = created {
                unsafe { let _ = CloseHandle(job); }
                return Err(format!("启动程序失败: {e}"));
            }

            let step = (|| -> Result<(), String> {
                unsafe { AssignProcessToJobObject(job, pi.hProcess) }
                    .map_err(|e| format!("绑定进程到 Job Object 失败: {e}"))?;

                if let Some(old_job) = self.job {
                    self.cancel_focus_watcher();
                    prepare_foreground_for_teardown(old_job);
                    unsafe { TerminateJobObject(old_job, 1) }
                        .map_err(|e| format!("结束旧程序失败: {e}"))?;
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while Self::active_processes(old_job)? > 0 {
                        if Instant::now() >= deadline {
                            return Err("旧程序尚未退出".to_string());
                        }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    unsafe { let _ = CloseHandle(old_job); }
                    self.job = None;
                }

                clear_taskbar_focus();
                grant_foreground_permission();

                let resumed = unsafe { ResumeThread(pi.hThread) };
                if resumed == u32::MAX {
                    return Err("恢复新程序线程失败".to_string());
                }
                self.job = Some(job);
                self.name = Some(name.to_string());
                self.focus_watcher = spawn_focus_watcher(job);
                Ok(())
            })();

            if step.is_err() {
                unsafe {
                    let _ = TerminateProcess(pi.hProcess, 1);
                    let _ = CloseHandle(job);
                }
            }
            unsafe {
                let _ = CloseHandle(pi.hProcess);
                let _ = CloseHandle(pi.hThread);
            }
            step
        }
    }

    impl Drop for Games {
        fn drop(&mut self) {
            self.cancel_focus_watcher();
            if let Some(job) = self.job.take() {
                unsafe { let _ = CloseHandle(job); }
            }
        }
    }

    fn emit_key(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> Result<(), String> {
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
        if sent != 1 {
            return Err("Windows 拒绝输入".to_string());
        }
        Ok(())
    }

    /// Press a Windows Virtual-Key code `count` times (1s hold + 100ms gap, matching `hinata-io`).
    pub fn press_key(vk: u16, count: u32) -> Result<(), String> {
        if vk == 0 || !(1..=20).contains(&count) {
            return Err("无效按键或次数".to_string());
        }
        for _ in 0..count {
            emit_key(vk, 0, KEYBD_EVENT_FLAGS(0))?;
            std::thread::sleep(Duration::from_secs(1));
            emit_key(vk, 0, KEYEVENTF_KEYUP)?;
            std::thread::sleep(Duration::from_millis(100));
        }
        Ok(())
    }

    /// Inject UTF-16 code units into the currently focused window (supports Chinese & Unicode).
    pub fn type_text(text: &str) -> Result<(), String> {
        if text.is_empty() || text.chars().count() > 2048 {
            return Err("无效文本长度".to_string());
        }
        for unit in text.encode_utf16() {
            emit_key(0, unit, KEYEVENTF_UNICODE)?;
            emit_key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)?;
        }
        Ok(())
    }

    /// Capture either a specific monitor (`Some(index)`) or the full virtual desktop
    /// across all monitors (`None`) in physical pixels as a base64 JPEG.
    pub fn screenshot(monitor: Option<usize>) -> Result<serde_json::Value, String> {
        enable_dpi_awareness();
        let monitors = enumerate_monitors();

        let (x, y, w, h, selected_index) = if let Some(idx) = monitor {
            let m = monitors
                .get(idx)
                .ok_or_else(|| format!("显示器 #{} 不存在（当前共 {} 台显示器）", idx + 1, monitors.len()))?;
            (m.x, m.y, m.width, m.height, Some(idx))
        } else if !monitors.is_empty() {
            let min_x = monitors.iter().map(|m| m.x).min().unwrap_or(0);
            let min_y = monitors.iter().map(|m| m.y).min().unwrap_or(0);
            let max_x = monitors.iter().map(|m| m.x + m.width).max().unwrap_or(0);
            let max_y = monitors.iter().map(|m| m.y + m.height).max().unwrap_or(0);
            (min_x, min_y, max_x - min_x, max_y - min_y, None)
        } else {
            unsafe {
                (
                    GetSystemMetrics(SM_XVIRTUALSCREEN),
                    GetSystemMetrics(SM_YVIRTUALSCREEN),
                    GetSystemMetrics(SM_CXVIRTUALSCREEN),
                    GetSystemMetrics(SM_CYVIRTUALSCREEN),
                    None,
                )
            }
        };

        if w <= 0 || h <= 0 {
            return Err("无法读取屏幕分辨率".to_string());
        }

        unsafe {
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return Err("无法获取桌面 DC".to_string());
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            let bmp = CreateCompatibleBitmap(screen_dc, w, h);
            if mem_dc.is_invalid() || bmp.is_invalid() {
                if !bmp.is_invalid() { let _ = DeleteObject(bmp); }
                if !mem_dc.is_invalid() { let _ = DeleteDC(mem_dc); }
                let _ = ReleaseDC(None, screen_dc);
                return Err("创建截图缓冲失败".to_string());
            }

            let old = SelectObject(mem_dc, bmp);
            let rop = ROP_CODE(SRCCOPY.0 | CAPTUREBLT.0);
            let blt_ok = BitBlt(mem_dc, 0, 0, w, h, screen_dc, x, y, rop);
            SelectObject(mem_dc, old);

            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h, // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..zeroed()
                },
                ..zeroed()
            };
            let mut bgra = vec![0u8; (w as usize) * (h as usize) * 4];
            let rows = if blt_ok.is_ok() {
                GetDIBits(
                    mem_dc,
                    bmp,
                    0,
                    h as u32,
                    Some(bgra.as_mut_ptr() as *mut _),
                    &mut bmi,
                    DIB_RGB_COLORS,
                )
            } else {
                0
            };

            let _ = DeleteObject(bmp);
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(None, screen_dc);

            if rows == 0 {
                return Err("截取屏幕像素失败".to_string());
            }

            let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
            for px in bgra.chunks_exact(4) {
                rgb.push(px[2]); // R
                rgb.push(px[1]); // G
                rgb.push(px[0]); // B
            }
            let data = encode_bounded_jpeg(&rgb, w as usize, h as usize)?;
            let monitor_list: Vec<serde_json::Value> = monitors
                .iter()
                .enumerate()
                .map(|(idx, m)| {
                    serde_json::json!({
                        "index": idx,
                        "name": m.name,
                        "primary": m.primary,
                        "x": m.x,
                        "y": m.y,
                        "width": m.width,
                        "height": m.height,
                    })
                })
                .collect();
            Ok(serde_json::json!({
                "mime": "image/jpeg",
                "data": data,
                "width": w,
                "height": h,
                "monitor": selected_index,
                "monitors": monitor_list,
            }))
        }
    }

    pub fn power(reboot: bool) -> Result<(), String> {
        let exe = system_directory()?.join("shutdown.exe");
        let flag = if reboot { "/r" } else { "/s" };
        let status = Command::new(exe)
            .args([flag, "/t", "0"])
            .creation_flags(CREATE_NO_WINDOW.0)
            .status()
            .map_err(|e| format!("执行电源操作失败: {e}"))?;
        if !status.success() {
            return Err(format!("shutdown.exe 退出码: {:?}", status.code()));
        }
        Ok(())
    }
}

#[cfg(windows)]
pub use win::{Games, SingleInstance, enable_dpi_awareness, power, press_key, screenshot, type_text};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_backoff_delays_retries_caps_and_resets_after_healthy_run() {
        use std::time::{Instant, Duration};
        let start = Instant::now();
        let mut retry = RestartBackoff::new();
        assert!(!retry.due(start, false));
        assert!(!retry.due(start + Duration::from_secs(1), false));
        assert!(retry.due(start + Duration::from_secs(2), false));
        assert!(!retry.due(start + Duration::from_secs(5), false));
        assert!(retry.due(start + Duration::from_secs(6), false));
        for seconds in [14, 30, 62, 122, 182] {
            assert!(retry.due(start + Duration::from_secs(seconds), false));
        }
        assert_eq!(retry.delay, 60);
        assert!(!retry.due(start + Duration::from_secs(183), true));
        assert!(!retry.due(start + Duration::from_secs(243), true));
        assert_eq!(retry.delay, 2);
        assert!(!retry.due(start + Duration::from_secs(244), false));
        assert!(retry.due(start + Duration::from_secs(246), false));
    }

    #[cfg(windows)]
    #[test]
    fn supervises_exited_game_without_duplicating_batch_children_or_old_game() {
        use std::{fs, time::{Duration, Instant}};
        let dir = std::env::temp_dir().join(format!("prism-supervisor-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let crash = dir.join("crash.cmd");
        let running = dir.join("running.cmd");
        fs::write(&crash, "@exit /b 1\r\n").unwrap();
        fs::write(&running, "@start \"\" /b ping.exe -n 30 127.0.0.1 >nul\r\n@exit /b 0\r\n").unwrap();
        let mut programs = HashMap::from([
            ("game".into(), crash.to_string_lossy().into_owned()),
            ("other".into(), running.to_string_lossy().into_owned()),
        ]);
        let mut games = Games::new();
        let now = Instant::now();
        assert_eq!(games.maintain(now, &programs).unwrap(), None);
        games.switch("game", &programs).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while games.current().is_some() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(games.current(), None);
        assert_eq!(games.maintain(now, &programs).unwrap(), None);
        // Use a persistent child for the relaunched game.
        programs.insert("game".into(), running.to_string_lossy().into_owned());
        assert_eq!(games.maintain(now + Duration::from_secs(2), &programs).unwrap(), Some("game".into()));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(games.current(), Some("game".into()));
        assert_eq!(games.maintain(now + Duration::from_secs(10), &programs).unwrap(), None);
        games.switch("other", &programs).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(games.current(), Some("other".into()));
        games.stop().unwrap();
        assert_eq!(games.current(), None);
        games.stop().unwrap(); // Stopping an already-stopped tree is idempotent.
        assert_eq!(games.maintain(now + Duration::from_secs(100), &programs).unwrap(), None);
        assert_eq!(games.maintain(now + Duration::from_secs(102), &programs).unwrap(), Some("other".into()));
        // Removing configuration must not restore the previous game.
        programs.clear();
        assert_eq!(games.maintain(now + Duration::from_secs(200), &programs).unwrap(), None);
        drop(games);
        // Closing the Job kills its children asynchronously; wait for script handles to close.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match fs::remove_dir_all(&dir) {
                Ok(()) => break,
                Err(e) if Instant::now() < deadline => { let _ = e; std::thread::sleep(Duration::from_millis(20)); }
                Err(e) => panic!("cleanup failed: {e}"),
            }
        }
    }

    #[test]
    fn rejects_unc_and_unsafe_batch_paths() {
        assert!(validate_launch_path(r"\\server\share\game.exe").is_err());
        assert!(validate_launch_path(r"C:\nonexistent\game.exe").is_err());
        assert!(validate_launch_path(r"C:\games\bad&cmd.bat").is_err());
    }

    #[test]
    fn encodes_rgb_image_under_limit() {
        let rgb = vec![128u8; 64 * 64 * 3];
        let b64 = encode_bounded_jpeg(&rgb, 64, 64).unwrap();
        assert!(!b64.is_empty());
        assert!(b64.len() < 10_000);
    }

    #[test]
    fn classifies_taskbar_desktop_and_console_window_classes() {
        assert!(is_taskbar_class("Shell_TrayWnd"));
        assert!(is_taskbar_class("shell_secondarytraywnd"));
        assert!(!is_taskbar_class("Progman"));

        assert!(is_desktop_class("Progman"));
        assert!(is_desktop_class("workerw"));
        assert!(!is_desktop_class("Shell_TrayWnd"));

        assert!(is_shell_or_taskbar_class("Shell_TrayWnd"));
        assert!(is_shell_or_taskbar_class("Progman"));
        assert!(!is_shell_or_taskbar_class("UnityWndClass"));

        assert!(is_console_class("ConsoleWindowClass"));
        assert!(is_console_class("pseudoconsolewindow"));
        assert!(!is_console_class("UnityWndClass"));
    }

    #[test]
    fn selects_primary_game_window_over_console_owned_and_splash_windows() {
        assert_eq!(select_best_window(&[]), None);

        let console = WindowCandidate {
            hwnd: 1,
            area: 1920 * 1080,
            unowned: true,
            is_console: true,
            minimized: false,
        };
        let minimized_game = WindowCandidate {
            hwnd: 2,
            area: 0,
            unowned: true,
            is_console: false,
            minimized: true,
        };
        let owned_popup = WindowCandidate {
            hwnd: 3,
            area: 1920 * 1080,
            unowned: false,
            is_console: false,
            minimized: false,
        };
        let splash = WindowCandidate {
            hwnd: 4,
            area: 400 * 300,
            unowned: true,
            is_console: false,
            minimized: false,
        };
        let main_game = WindowCandidate {
            hwnd: 5,
            area: 1920 * 1080,
            unowned: true,
            is_console: false,
            minimized: false,
        };

        assert_eq!(
            select_best_window(&[console, minimized_game, owned_popup, splash, main_game]),
            Some(main_game)
        );
        assert_eq!(
            select_best_window(&[console, minimized_game, owned_popup]),
            Some(owned_popup)
        );
        assert_eq!(
            select_best_window(&[console, minimized_game]),
            Some(minimized_game)
        );
    }

    #[cfg(windows)]
    #[test]
    fn job_process_ids_and_focus_watcher_clean_up_on_stop() {
        use std::{fs, time::{Duration, Instant}};
        let dir = std::env::temp_dir().join(format!("prism-focus-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let running = dir.join("running.cmd");
        fs::write(&running, "@start \"\" /b ping.exe -n 30 127.0.0.1 >nul\r\n@exit /b 0\r\n").unwrap();
        let programs = HashMap::from([("game".into(), running.to_string_lossy().into_owned())]);

        let mut games = Games::new();
        games.switch("game", &programs).unwrap();
        std::thread::sleep(Duration::from_millis(300));

        let job = games.job_handle().expect("active job handle");
        let pids = win::job_process_ids(job).expect("read job process ids");
        assert!(!pids.is_empty());

        games.stop().unwrap();
        assert_eq!(games.current(), None);
        drop(games);

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match fs::remove_dir_all(&dir) {
                Ok(()) => break,
                Err(e) if Instant::now() < deadline => {
                    let _ = e;
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(e) => panic!("cleanup failed: {e}"),
            }
        }
    }
}
