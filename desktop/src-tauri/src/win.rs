//! The few things Windows does that Tauri has no API for.
use std::{ffi::c_void, fs, path::Path, ptr};
use windows_sys::Win32::{
    Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR},
    System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ},
    UI::{
        Shell::ShellExecuteW,
        WindowsAndMessaging::{MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONERROR, MB_ICONWARNING, MB_SETFOREGROUND, MB_TOPMOST, MB_YESNO, SW_SHOWNORMAL},
    },
};

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn dialog(text: &str, style: u32) -> i32 {
    unsafe { MessageBoxW(ptr::null_mut(), wide(text).as_ptr(), wide("Relay").as_ptr(), style | MB_SETFOREGROUND | MB_TOPMOST) }
}

pub fn error(text: &str) {
    dialog(text, MB_ICONERROR);
}

pub fn confirm(text: &str) -> bool {
    dialog(text, MB_ICONWARNING | MB_YESNO | MB_DEFBUTTON2) == IDYES
}

/// Opens a page in the default browser. Links come from agent output, so nothing but web pages may get through.
pub fn browse(url: &str) {
    if url.starts_with("http://") || url.starts_with("https://") {
        unsafe { ShellExecuteW(ptr::null_mut(), wide("open").as_ptr(), wide(url).as_ptr(), ptr::null(), ptr::null(), SW_SHOWNORMAL) };
    }
}

/// Paints the title bar in the page's own background, #090b0f. Colours are 0x00BBGGRR. Windows 10 ignores this and stays dark.
pub fn blend_titlebar(hwnd: *mut c_void) {
    for (attribute, color) in [(DWMWA_CAPTION_COLOR, 0x000f_0b09_u32), (DWMWA_BORDER_COLOR, 0x0022_1915), (DWMWA_TEXT_COLOR, 0x00b9_aca3)] {
        unsafe { DwmSetWindowAttribute(hwnd, attribute as u32, ptr::from_ref(&color).cast(), 4) };
    }
}

/// Windows drops toasts from an app it does not know, and a portable .exe has no Start menu entry to know it by.
pub fn register_toasts(app_id: &str, data_dir: &Path) {
    let icon = data_dir.join("icon.png");
    let _ = fs::create_dir_all(data_dir);
    let _ = fs::write(&icon, include_bytes!("../icons/icon.png"));
    let key = wide(&format!("Software\\Classes\\AppUserModelId\\{app_id}"));
    for (name, value) in [("DisplayName", "Relay"), ("IconUri", &icon.to_string_lossy())] {
        let value = wide(value);
        unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), wide(name).as_ptr(), REG_SZ, value.as_ptr().cast(), (value.len() * 2) as u32) };
    }
}
