#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod codex;
mod control;
mod service;
mod source;
#[cfg(target_os = "macos")]
mod hotkey;
mod live;
mod media;

use eframe::egui::{self, Color32, RichText};
use live::Ctrl;
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex, atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering::Relaxed}, mpsc},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::mpsc::UnboundedSender;

pub enum Ev {
    Status(String),
    Offline(String),
    Said(&'static str, String),
    TurnEnd,
    Interrupted,
    Audio(Vec<i16>),
    Ask { id: String, task: String },
    Action { id: String, action: serde_json::Value },
    AskCancelled(String),
    CodexDone { id: Option<String>, report: codex::Report },
}

/// State the audio and capture threads need.
#[derive(Default)]
pub struct Shared {
    pub screen: AtomicBool,
    pub mic: AtomicBool,
    pub headphones: AtomicBool,
    pub monitor: AtomicUsize,
    pub out_rate: AtomicU32,
    pub playback: Mutex<VecDeque<f32>>,
    pub capture_error: Mutex<Option<String>>,
    last_spoke: AtomicU64,
}

impl Shared {
    fn now() -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
    }

    pub fn mark_speaking(&self) {
        self.last_spoke.store(Self::now(), Relaxed);
    }

    /// True until shortly after playback ends, so room echo fades first.
    pub fn speaking(&self) -> bool {
        Self::now().saturating_sub(self.last_spoke.load(Relaxed)) < 400
    }
}

struct Connection { ctrl: UnboundedSender<Ctrl>, _audio: Vec<cpal::Stream> }

struct App {
    rt: tokio::runtime::Runtime,
    shared: Arc<Shared>,
    tx: mpsc::Sender<Ev>,
    rx: mpsc::Receiver<Ev>,
    key: Option<String>,
    conn: Option<Connection>,
    status: String,
    speaker_rs: media::Resampler,
    log: Vec<(&'static str, String)>,
    new_turn: bool,
    input: String,
    proactive: bool,
    monitors: Vec<String>,
    folder: String,
    codex_tier: codex::Tier,
    allow_edits: bool,
    asks: VecDeque<(String, String)>,
    codex_busy: bool,
    codex_session: Option<(String, String)>, // (folder, session id)
}

/// Reads a setting from the environment, or from a .env file in the current folder or next to the program.
fn setting(name: &str) -> Option<String> {
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from));
    let from_file = || [Some(PathBuf::from(".")), exe_dir].into_iter().flatten()
        .filter_map(|d| std::fs::read_to_string(d.join(".env")).ok())
        .find_map(|t| parse_env(&t, name));
    std::env::var(name).ok().filter(|v| !v.is_empty()).or_else(from_file)
}

fn parse_env(text: &str, name: &str) -> Option<String> {
    text.trim_start_matches('\u{feff}').lines().find_map(|l| {
        let (k, v) = l.split_once('=')?;
        let v = v.trim().trim_matches('"');
        (k.trim() == name && !v.is_empty()).then(|| v.to_owned())
    })
}

impl App {
    fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        let key = setting("GEMINI_API_KEY");
        let status = if key.is_some() { "Ready" } else { "No GEMINI_API_KEY found. Put it in .env, then restart." };
        let here = || std::env::current_dir().unwrap_or_default().display().to_string();
        Self {
            rt: tokio::runtime::Runtime::new().expect("could not start async runtime"),
            shared: Arc::default(),
            tx,
            rx,
            key,
            conn: None,
            status: status.into(),
            speaker_rs: media::Resampler::new(24_000, 48_000),
            log: vec![],
            new_turn: true,
            input: String::new(),
            proactive: false,
            monitors: media::monitor_names(),
            folder: setting("PROJECT_DIR").unwrap_or_else(here),
            codex_tier: codex::Tier::default(),
            allow_edits: false,
            asks: VecDeque::new(),
            codex_busy: false,
            codex_session: None,
        }
    }

    fn note(&mut self, who: &'static str, text: impl Into<String>) {
        self.log.push((who, text.into()));
        self.new_turn = true;
    }

    fn start(&mut self, ctx: &egui::Context) {
        let Some(key) = self.key.clone() else { return };
        if !key.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
            self.status = "GEMINI_API_KEY has unexpected characters in it.".into();
            return;
        }
        let (ctrl, ctrl_rx) = tokio::sync::mpsc::unbounded_channel();
        let (media_tx, media_rx) = tokio::sync::mpsc::channel(64);
        let mut audio = vec![];
        self.shared.out_rate.store(0, Relaxed);
        match media::open_speaker(self.shared.clone()) {
            Ok(s) => audio.push(s),
            Err(e) => self.note("System", format!("Speakers unavailable: {e}. Replies will be text only.")),
        }
        self.speaker_rs = media::Resampler::new(24_000, self.shared.out_rate.load(Relaxed).max(8_000));
        match media::open_mic(self.shared.clone(), media_tx.clone()) {
            Ok(s) => audio.push(s),
            Err(e) => self.note("System", format!("Microphone unavailable: {e}. You can still type.")),
        }
        let shared = self.shared.clone();
        std::thread::spawn(move || media::stream_screen(shared, media_tx));
        let (tx, ctx) = (self.tx.clone(), ctx.clone());
        let emit = move |e| {
            let _ = tx.send(e);
            ctx.request_repaint();
        };
        self.rt.spawn(live::run(format!("{}?key={key}", live::GOOGLE_WS), self.proactive, ctrl_rx, media_rx, emit));
        self.conn = Some(Connection { ctrl, _audio: audio });
        self.status = "Connecting...".into();
    }

    fn send(&self, v: serde_json::Value) {
        if let Some(c) = &self.conn {
            let _ = c.ctrl.send(Ctrl::Send(v));
        }
    }

    /// Only called from your own click or keypress: approving a Gemini request, or sending your own text.
    fn run_codex(&mut self, id: Option<String>, task: String, ctx: &egui::Context) {
        let folder = PathBuf::from(self.folder.trim());
        if !folder.is_dir() {
            let why = format!("Project folder not found: {}", folder.display());
            if let Some(id) = id {
                self.send(live::tool_reply(&id, &why));
            }
            return self.note("System", why);
        }
        // Full resolution, and only if you are already sharing the screen.
        let shot = self.shared.screen.load(Relaxed).then(|| {
            let dir = std::env::temp_dir().join("screenlive");
            std::fs::create_dir_all(&dir).ok()?;
            let path = dir.join("screen.jpg");
            std::fs::write(&path, media::capture(self.shared.monitor.load(Relaxed), None).ok()?).ok()?;
            Some(path)
        }).flatten();
        let resume = self.codex_session.as_ref().filter(|s| s.0 == self.folder).map(|s| s.1.clone());
        let (tx, ctx, tier, edits) = (self.tx.clone(), ctx.clone(), self.codex_tier, self.allow_edits);
        self.note("To Codex", task.clone());
        self.codex_busy = true;
        codex::ready();
        self.rt.spawn(async move {
            let report = codex::run(&task, &folder, tier, edits, resume.as_deref(), shot.as_deref()).await;
            if let Some(p) = shot {
                let _ = std::fs::remove_file(p);
            }
            let _ = tx.send(Ev::CodexDone { id, report });
            ctx.request_repaint();
        });
    }

    fn handle(&mut self, ev: Ev) {
        match ev {
            Ev::Status(s) => self.status = s,
            Ev::Offline(why) => {
                self.conn = None;
                self.asks.clear();
                self.shared.playback.lock().unwrap().clear();
                self.status = why;
            }
            Ev::Said(who, t) => match self.log.last_mut() {
                Some((w, line)) if *w == who && !self.new_turn => line.push_str(&t),
                _ => {
                    self.log.push((who, t.trim_start().into()));
                    self.new_turn = false;
                }
            },
            Ev::TurnEnd => self.new_turn = true,
            Ev::Interrupted => {
                self.shared.playback.lock().unwrap().clear();
                self.new_turn = true;
            }
            Ev::Audio(pcm) => {
                if self.shared.out_rate.load(Relaxed) == 0 {
                    return; // no speakers
                }
                let mut queue = self.shared.playback.lock().unwrap();
                for s in pcm {
                    self.speaker_rs.push(s as f32 / 32768.0, |x| queue.push_back(x));
                }
            }
            Ev::Action { .. } => {}
            Ev::Ask { id, task } => self.asks.push_back((id, task)),
            Ev::AskCancelled(id) => self.asks.retain(|a| a.0 != id),
            Ev::CodexDone { id, report } => {
                self.codex_busy = false;
                if let Some(s) = report.session {
                    self.codex_session = Some((self.folder.clone(), s));
                }
                if let Some(id) = id {
                    let short: String = report.text.chars().take(4000).collect();
                    self.send(live::tool_reply(&id, &short));
                }
                self.note("Codex", report.text);
            }
        }
    }

    fn controls(&mut self, ui: &mut egui::Ui, ctx: &egui::Context) {
        let live = self.conn.is_some();
        ui.horizontal_wrapped(|ui| {
            if live {
                if ui.button("Stop").clicked() && let Some(c) = &self.conn {
                    let _ = c.ctrl.send(Ctrl::Stop);
                    self.status = "Stopping...".into();
                }
            } else if ui.add_enabled(self.key.is_some(), egui::Button::new("Go live")).clicked() {
                self.start(ctx);
            }
            toggle(ui, &self.shared.screen, "Share screen");
            toggle(ui, &self.shared.mic, "Mic");
            toggle(ui, &self.shared.headphones, "Headphones")
                .on_hover_text("On: you can talk over Gemini. Off: the mic pauses while it speaks.");
            ui.add_enabled(!live, egui::Checkbox::new(&mut self.proactive, "Speak up on its own"))
                .on_hover_text("Comments when your screen changes. Uses more tokens. Set before going live.");
            if self.monitors.len() > 1 {
                let mut m = self.shared.monitor.load(Relaxed);
                egui::ComboBox::from_id_salt("monitor")
                    .selected_text(format!("{}: {}", m + 1, self.monitors[m]))
                    .show_ui(ui, |ui| {
                        for (i, name) in self.monitors.iter().enumerate() {
                            ui.selectable_value(&mut m, i, format!("{}: {name}", i + 1));
                        }
                    });
                self.shared.monitor.store(m, Relaxed);
            }
        });
        ui.horizontal_wrapped(|ui| {
            ui.label(&self.status);
            if live && self.shared.screen.load(Relaxed) {
                ui.label(RichText::new("Your screen is being sent to Google").color(Color32::from_rgb(230, 90, 80)).strong());
            }
            if let Some(e) = &*self.shared.capture_error.lock().unwrap() {
                ui.label(format!("Screen capture failed: {e}"));
            }
        });
        ui.horizontal_wrapped(|ui| {
            let label = ui.label("Codex folder");
            ui.add_enabled(!self.codex_busy, egui::TextEdit::singleline(&mut self.folder).desired_width(260.0))
                .labelled_by(label.id);
            ui.add_enabled(!self.codex_busy, egui::Checkbox::new(&mut self.allow_edits, "Allow file edits"))
                .on_hover_text("When off, Codex runs with a read-only filesystem sandbox.");
            ui.add_enabled_ui(!self.codex_busy, |ui| {
                egui::ComboBox::from_id_salt("codex-tier").selected_text(self.codex_tier.label())
                    .show_ui(ui, |ui| {
                        for tier in codex::Tier::ALL {
                            ui.selectable_value(&mut self.codex_tier, tier, tier.label());
                        }
                    });
            });
            if self.codex_busy {
                ui.spinner();
                if ui.button("Stop Codex").clicked() {
                    codex::stop();
                }
            }
        });
    }

    fn approval(&mut self, ui: &mut egui::Ui, ctx: &egui::Context) {
        let Some((_, task)) = self.asks.front_mut() else { return };
        let mode = if self.allow_edits { "can edit files" } else { "read only" };
        ui.strong(format!("Gemini wants Codex to do this ({mode}). Check it, and edit it if needed:"));
        egui::ScrollArea::vertical().id_salt("ask").max_height(160.0)
            .show(ui, |ui| ui.add(egui::TextEdit::multiline(task).desired_width(f32::INFINITY)));
        let (mut run, mut decline) = (false, false);
        ui.horizontal(|ui| {
            run = ui.add_enabled(!self.codex_busy, egui::Button::new("Run it")).clicked();
            decline = ui.button("Decline").clicked();
        });
        if (run || decline) && let Some((id, task)) = self.asks.pop_front() {
            if run {
                self.run_codex(Some(id), task, ctx);
            } else {
                self.send(live::tool_reply(&id, "The user declined this task."));
            }
        }
        ui.separator();
    }

    fn compose(&mut self, ui: &mut egui::Ui, ctx: &egui::Context) {
        let live = self.conn.is_some();
        // Taken before the text box sees them, so plain Enter sends and Shift+Enter adds a line.
        let focused = ctx.memory(|m| m.has_focus(egui::Id::unique("input")));
        let (to_codex, to_gemini) = if focused {
            ui.input_mut(|i| (
                i.consume_key(egui::Modifiers::CTRL, egui::Key::Enter),
                !i.modifiers.shift && i.consume_key(egui::Modifiers::NONE, egui::Key::Enter),
            ))
        } else {
            (false, false)
        };
        ui.add(egui::TextEdit::multiline(&mut self.input).id(egui::Id::unique("input"))
            .desired_rows(2).desired_width(f32::INFINITY)
            .hint_text("Enter sends to Gemini. Ctrl+Enter sends to Codex."));
        let typed = !self.input.trim().is_empty();
        let (gemini_ok, codex_ok) = (live && typed, !self.codex_busy && typed);
        ui.horizontal(|ui| {
            let gemini = ui.add_enabled(gemini_ok, egui::Button::new("Send to Gemini")).clicked() || (to_gemini && gemini_ok);
            let codex = ui.add_enabled(codex_ok, egui::Button::new("Send to Codex")).clicked() || (to_codex && codex_ok);
            if gemini || codex {
                let t = std::mem::take(&mut self.input).trim().to_owned();
                if codex {
                    self.run_codex(None, t, ctx);
                } else {
                    self.send(live::text_msg(&t));
                    self.note("You", t);
                }
            }
        });
    }
}

fn toggle(ui: &mut egui::Ui, flag: &AtomicBool, label: &str) -> egui::Response {
    let mut on = flag.load(Relaxed);
    let r = ui.checkbox(&mut on, label);
    flag.store(on, Relaxed);
    r
}

impl eframe::App for App {
    fn ui(&mut self, ui: &mut egui::Ui, _: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        while let Ok(ev) = self.rx.try_recv() {
            self.handle(ev);
        }
        egui::Panel::top("controls").show(ui, |ui| {
            ui.add_space(4.0);
            self.controls(ui, &ctx);
            ui.add_space(4.0);
        });
        egui::Panel::bottom("compose").show(ui, |ui| {
            ui.add_space(4.0);
            self.approval(ui, &ctx);
            self.compose(ui, &ctx);
            ui.add_space(4.0);
        });
        egui::CentralPanel::default().show(ui, |ui| {
            egui::ScrollArea::vertical().stick_to_bottom(true).auto_shrink(false).show(ui, |ui| {
                for (who, text) in &self.log {
                    ui.strong(*who);
                    ui.add(egui::Label::new(text).wrap().selectable(true));
                    ui.add_space(6.0);
                }
            });
        });
    }

    fn on_exit(&mut self, _: Option<&eframe::glow::Context>) {
        codex::stop();
    }
}

fn main() -> eframe::Result {
    if let Some(arg) = std::env::args_os().nth(1) {
        if arg == "--service" && std::env::args_os().len() == 2 {
            service::run();
            return Ok(());
        }
        if !cfg!(target_os = "macos") || !arg.to_string_lossy().starts_with("-psn_") {
            eprintln!("Usage: ScreenLive [--service]");
            std::process::exit(2);
        }
    }
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default().with_inner_size([640.0, 720.0]).with_min_inner_size([420.0, 400.0]),
        ..Default::default()
    };
    eframe::run_native("ScreenLive", options, Box::new(|_| Ok(Box::new(App::new()))))
}

#[test]
fn env_file_parsing() {
    let t = "\u{feff}GEMINI_API_KEY = \"abc\"\r\nPROJECT_DIR=\r\n";
    assert_eq!(parse_env(t, "GEMINI_API_KEY").as_deref(), Some("abc"));
    assert_eq!(parse_env(t, "PROJECT_DIR"), None);
}
