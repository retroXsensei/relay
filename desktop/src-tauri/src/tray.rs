//! The tray icon, its menu, and the toasts. All of it follows the daemon's event stream, so nothing polls.
use crate::{daemon, win, Relay, APP_ID, SUMMON};
use serde_json::Value;
use std::{collections::HashSet, sync::Mutex, thread, time::Duration};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Wry,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_notification::NotificationExt;

const RECONNECT: Duration = Duration::from_secs(2);

/// The queue of one space: `phase` is a run phase of `server/runner.mjs`.
#[derive(Clone, Debug, PartialEq)]
struct Queue {
    space: String,
    phase: String,
    pausing: bool,
    step: String,
}

/// What the daemon last said, reduced to what the tray shows.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Live {
    online: bool,
    approvals: usize,
    queues: Vec<Queue>,
    lanes: usize,
    sessions: usize,
    terminals: usize,
}

fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

/// Titles come from prompts and agents. Control and direction marks could make a line read differently from what it is.
fn clip(value: &str, max: usize) -> String {
    let clean: String = value.chars().map(|c| if c.is_control() { ' ' } else { c }).filter(|c| !matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')).collect();
    if clean.chars().count() <= max {
        return clean;
    }
    clean.chars().take(max - 1).chain(['…']).collect()
}

impl Live {
    /// The daemon's `state` event.
    fn state(&mut self, data: &Value) {
        self.queues = list(&data["workspaces"])
            .filter(|ws| ws["run"].is_object())
            .map(|ws| {
                let run = &ws["run"];
                let step = list(&ws["steps"]).find(|step| step["id"] == run["stepId"]);
                Queue { space: text(&ws["id"]), phase: text(&run["phase"]), pausing: run["pauseAfter"] == true, step: step.map(|s| text(&s["title"])).unwrap_or_default() }
            })
            .collect();
        self.lanes = list(&data["groups"]).flat_map(|group| list(&group["lanes"])).filter(|lane| lane["run"].is_object()).count();
        self.terminals = list(&data["terminals"]).count();
    }

    /// The daemon's `dock` event.
    fn dock(&mut self, data: &Value) {
        self.sessions = list(&data["sessions"]).filter(|session| session["state"] == "working").count();
    }

    /// What quitting would cut off, to ask about first.
    pub fn at_risk(&self) -> Option<String> {
        if !self.queues.is_empty() || self.lanes > 0 || self.sessions > 0 {
            return Some("Relay is still working. Quitting stops the running agents.".into());
        }
        match self.terminals {
            0 => None,
            1 => Some("A terminal is open. Quitting closes it and whatever runs in it.".into()),
            n => Some(format!("{n} terminals are open. Quitting closes them and whatever runs in them.")),
        }
    }

    fn status(&self) -> String {
        let queue = |phase: &str| self.queues.iter().find(|q| q.phase == phase);
        let what = if !self.online {
            "Offline".into()
        } else if self.approvals > 0 {
            "Blocked (Approval Needed)".into()
        } else if queue("blocked").is_some() {
            "Blocked (Step Failed)".into()
        } else if let Some(q) = queue("running") {
            format!("{} ({})", if q.pausing { "Pausing" } else { "Working" }, clip(&q.step, 48))
        } else if self.lanes > 0 {
            format!("Working ({} {})", self.lanes, if self.lanes == 1 { "lane" } else { "lanes" })
        } else if self.sessions > 0 {
            "Working (Studio)".into()
        } else if queue("cooldown").is_some() {
            "Waiting for Quota".into()
        } else if queue("delay").is_some() {
            "Scheduled".into()
        } else if queue("paused").is_some() {
            "Paused".into()
        } else {
            "Idle".into()
        };
        format!("Relay · {what}")
    }

    /// The menu label and the calls behind it: pause whatever moves; when nothing does, continue what was paused.
    fn toggle(&self) -> (&'static str, Vec<String>) {
        let calls = |action: fn(&Queue) -> Option<&'static str>| -> Vec<String> { self.queues.iter().filter_map(|q| Some(format!("/api/workspaces/{}/run/{}", q.space, action(q)?))).collect() };
        let pause = calls(|q| (!q.pausing && matches!(q.phase.as_str(), "running" | "delay" | "cooldown")).then_some("pause"));
        if self.online && !pause.is_empty() {
            return ("Pause Queue", pause);
        }
        let resume = calls(|q| match q.phase.as_str() {
            "paused" => Some("resume"),
            _ if q.pausing => Some("unpause"),
            _ => None,
        });
        if self.online && !resume.is_empty() {
            return ("Resume Queue", resume);
        }
        ("Pause / Resume Queue", Vec::new())
    }
}

#[derive(Debug, PartialEq)]
struct Toast {
    title: &'static str,
    body: String,
    sound: &'static str,
}

/// What a `notice` event is worth. Approvals are not here: they come from `hooks`, which also lists the ones we missed.
fn notice_toast(notice: &Value, watching: bool) -> Option<Toast> {
    let title = clip(&text(&notice["title"]), 100);
    let (heading, body) = match notice["kind"].as_str()? {
        "step-failed" => ("Step failed", format!("{title}\n{}", clip(&text(&notice["error"]), 160)).trim().to_owned()),
        "queue-done" if !watching => ("Queue finished", title),
        "queue-failed" if !watching => ("Queue finished with failures", title),
        _ => return None,
    };
    Some(Toast { title: heading, body, sound: "Default" })
}

/// Toasts for the approvals not announced yet. `seen` then holds exactly the ones that are still open.
fn approval_toasts(approvals: &Value, seen: &mut HashSet<String>) -> Vec<Toast> {
    let toasts = list(approvals)
        .filter(|a| !seen.contains(a["id"].as_str().unwrap_or_default()))
        .map(|a| Toast { title: "Approval needed", body: clip(&format!("{}: {} {}", text(&a["title"]), text(&a["tool"]), text(&a["target"])), 200), sound: "Reminder" })
        .collect();
    *seen = list(approvals).map(|a| text(&a["id"])).collect();
    toasts
}

fn show(app: &AppHandle, toast: Toast) {
    let _ = app.notification().builder().title(toast.title).body(toast.body).sound(toast.sound).show();
}

pub struct Tray {
    status: MenuItem<Wry>,
    toggle: MenuItem<Wry>,
    pub live: Mutex<Live>,
}

impl Tray {
    fn update(&self, app: &AppHandle, change: impl FnOnce(&mut Live)) {
        let mut live = self.live.lock().unwrap();
        let before = live.clone();
        change(&mut live);
        if *live == before {
            return;
        }
        let status = live.status();
        let (label, calls) = live.toggle();
        drop(live); // the setters below wait for the main thread, which may be waiting for this lock
        let _ = self.status.set_text(status.replace('&', "&&")); // a single & would underline the next letter
        let _ = self.toggle.set_text(label);
        let _ = self.toggle.set_enabled(!calls.is_empty());
        if let Some(icon) = app.tray_by_id("relay") {
            let _ = icon.set_tooltip(Some(status));
        }
    }
}

pub fn build(app: &AppHandle, shortcut: bool) -> tauri::Result<Tray> {
    let live = Live::default();
    let item = |id: &str, label: &str, enabled| MenuItem::with_id(app, id, label, enabled, None::<&str>);
    let status = item("status", &live.status(), false)?;
    let toggle = item("toggle", live.toggle().0, false)?;
    let open = item("open", &if shortcut { format!("Open Relay ({SUMMON})") } else { "Open Relay".into() }, true)?;
    let browser = item("browser", "Open in Browser", true)?;
    let quit = item("quit", "Quit Relay (Stop Daemon)", true)?;
    let startup = CheckMenuItem::with_id(app, "startup", "Launch on Windows Startup", true, app.autolaunch().is_enabled().unwrap_or(false), None::<&str>)?;
    let line = || PredefinedMenuItem::separator(app);
    let menu = Menu::with_items(app, &[&status, &line()?, &open, &toggle, &browser, &startup, &line()?, &quit])?;

    TrayIconBuilder::with_id("relay")
        .icon(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .tooltip(live.status())
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|icon, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                crate::open(icon.app_handle());
            }
        })
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => crate::open(app),
            "browser" => win::browse(&app.state::<Relay>().daemon.url),
            "startup" => {
                let auto = app.autolaunch();
                let on = auto.is_enabled().unwrap_or(false);
                let _ = if on { auto.disable() } else { auto.enable() };
                let _ = startup.set_checked(auto.is_enabled().unwrap_or(on)); // what Windows says, not what was clicked
            }
            "toggle" => {
                let app = app.clone();
                thread::spawn(move || {
                    let calls = app.state::<Tray>().live.lock().unwrap().toggle().1;
                    for path in calls {
                        app.state::<Relay>().daemon.post(&path); // a refusal shows as a status that does not change
                    }
                });
            }
            "quit" => crate::quit(app),
            _ => {}
        })
        .build(app)?;
    Ok(Tray { status, toggle, live: Mutex::new(live) })
}

/// Follows the daemon for as long as the app runs, across restarts of the daemon.
pub fn watch(app: &AppHandle) {
    win::register_toasts(APP_ID, &daemon::data_dir());
    let handle = app.clone();
    let _ = app.notification().on_action(move |_| crate::open(&handle));
    let tray = app.state::<Tray>();
    let mut seen = HashSet::new();
    loop {
        app.state::<Relay>().daemon.listen("state,hooks,dock,notice", |event, data| match event {
            "state" => tray.update(app, |live| {
                live.online = true;
                live.state(data);
            }),
            "dock" => tray.update(app, |live| live.dock(data)),
            "hooks" => {
                tray.update(app, |live| live.approvals = list(&data["approvals"]).count());
                approval_toasts(&data["approvals"], &mut seen).into_iter().for_each(|toast| show(app, toast));
            }
            "notice" => {
                let watching = app.get_webview_window("main").is_some_and(|w| w.is_focused().unwrap_or(false));
                if let Some(toast) = notice_toast(data, watching) {
                    show(app, toast);
                }
            }
            _ => {}
        });
        tray.update(app, |live| *live = Live::default());
        thread::sleep(RECONNECT);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn live(phase: Value, pausing: bool) -> Live {
        let mut live = Live { online: true, ..Live::default() };
        let run = if phase.is_null() { Value::Null } else { json!({ "phase": phase, "stepId": "b", "pauseAfter": pausing }) };
        live.state(&json!({ "workspaces": [{ "id": "w", "run": run, "steps": [{ "id": "a", "title": "One" }, { "id": "b", "title": "Two & three" }] }], "groups": [] }));
        live
    }

    #[test]
    fn status_and_toggle_follow_the_queue() {
        let cases = [
            (json!(null), false, "Relay · Idle", "Pause / Resume Queue", ""),
            (json!("running"), false, "Relay · Working (Two & three)", "Pause Queue", "pause"),
            (json!("running"), true, "Relay · Pausing (Two & three)", "Resume Queue", "unpause"),
            (json!("paused"), true, "Relay · Paused", "Resume Queue", "resume"),
            (json!("cooldown"), false, "Relay · Waiting for Quota", "Pause Queue", "pause"),
            (json!("blocked"), false, "Relay · Blocked (Step Failed)", "Pause / Resume Queue", ""),
        ];
        for (phase, pausing, status, label, action) in cases {
            let live = live(phase, pausing);
            let calls = if action.is_empty() { vec![] } else { vec![format!("/api/workspaces/w/run/{action}")] };
            assert_eq!((live.status().as_str(), live.toggle()), (status, (label, calls)));
        }
        assert_eq!(Live::default().status(), "Relay · Offline");
    }

    #[test]
    fn approvals_come_first_and_lanes_and_sessions_count_as_work() {
        let mut now = live(json!("running"), false);
        now.approvals = 1;
        assert_eq!(now.status(), "Relay · Blocked (Approval Needed)");
        let mut idle = live(json!(null), false);
        assert_eq!(idle.at_risk(), None);
        idle.state(&json!({ "terminals": [{ "id": "t" }] }));
        assert_eq!((idle.status().as_str(), idle.at_risk().unwrap().starts_with("A terminal is open")), ("Relay · Idle", true));
        idle.dock(&json!({ "sessions": [{ "state": "working" }, { "state": "idle" }] }));
        assert_eq!((idle.status().as_str(), idle.at_risk().unwrap().starts_with("Relay is still working")), ("Relay · Working (Studio)", true));
        idle.state(&json!({ "groups": [{ "lanes": [{ "run": { "phase": "running" } }, { "run": null }] }] }));
        assert_eq!(idle.status(), "Relay · Working (1 lane)");
    }

    #[test]
    fn each_approval_is_announced_once() {
        let mut seen = HashSet::new();
        let a = json!({ "id": "1", "title": "Clean up", "tool": "Bash", "target": "rm x" });
        let b = json!({ "id": "2", "title": "Next", "tool": "Bash", "target": "ls" });
        assert_eq!(approval_toasts(&json!([a]), &mut seen)[0].body, "Clean up: Bash rm x");
        assert_eq!(approval_toasts(&json!([a, b]), &mut seen).len(), 1);
        assert_eq!(approval_toasts(&json!([]), &mut seen).len(), 0);
        assert!(seen.is_empty());
    }

    #[test]
    fn notices_worth_a_toast() {
        let toast = |kind: &str, watching| notice_toast(&json!({ "kind": kind, "title": "Tests", "error": "exit 1" }), watching).map(|t| (t.title, t.body));
        assert_eq!(toast("step-failed", true), Some(("Step failed", "Tests\nexit 1".into())));
        assert_eq!(toast("queue-done", false), Some(("Queue finished", "Tests".into())));
        assert_eq!(toast("queue-failed", false).unwrap().0, "Queue finished with failures");
        assert_eq!((toast("queue-done", true), toast("step-done", false), toast("approval", false)), (None, None, None));
    }

    #[test]
    fn long_and_misleading_titles_are_cleaned() {
        assert_eq!(clip("a\nb\u{202e}c", 10), "a bc");
        assert_eq!(clip("abcdef", 4), "abc…");
    }
}
