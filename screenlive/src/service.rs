//! One local OpenCode share per child process. No listening socket or persistent grants.
use crate::{
    Ev, Shared,
    control::{self, Action},
    live::{self, Ctrl, Mode},
    media, parse_env,
    source::{self, Source},
};
use serde_json::{Value, json};
use std::{
    io::{BufRead, Read},
    path::PathBuf,
    sync::{Arc, atomic::Ordering::Relaxed},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    task::spawn_blocking,
    time::{self, Instant},
};

const HEARTBEAT: Duration = Duration::from_secs(8);
const APPROVAL: Duration = Duration::from_secs(20);
type Result<T> = std::result::Result<T, String>;

fn output(v: Value) {
    println!("{v}");
}

fn read_commands(mut input: impl BufRead, tx: mpsc::Sender<Value>, _owner: oneshot::Sender<()>) {
    // Dropping the owner on EOF, malformed input or Stop cancels even a stalled handshake.
    loop {
        let mut line = String::new();
        if input.by_ref().take(65536).read_line(&mut line).is_err() || !line.ends_with('\n') {
            break;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            break;
        };
        if v["op"] == "stop" || tx.try_send(v).is_err() {
            break;
        }
    }
}

pub fn run() {
    let (tx, rx) = mpsc::channel(32);
    let (owner, closed) = oneshot::channel();
    std::thread::spawn(move || read_commands(std::io::stdin().lock(), tx, owner));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let result = runtime.block_on(async {
        tokio::select! {
            biased;
            _ = closed => Ok(()),
            result = dialogue(rx) => result,
        }
    });
    runtime.shutdown_background();
    if let Err(text) = result {
        output(json!({"event":"error","text":text}));
    }
    output(json!({"event":"stopped"}));
}

fn endpoint() -> Result<String> {
    // A project may contain an unrelated .env. Use only our installed key or the process environment.
    let key = std::env::var("GEMINI_API_KEY")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let exe = std::env::current_exe().ok()?;
            parse_env(
                &std::fs::read_to_string(exe.parent()?.join(".env")).ok()?,
                "GEMINI_API_KEY",
            )
        })
        .filter(|s| {
            s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        })
        .ok_or("Set GEMINI_API_KEY in screenlive/.env.")?;
    Ok(format!("{}?key={key}", live::GOOGLE_WS))
}

fn peekaboo() -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let path = std::env::home_dir()?.join(".local/share/model-tools/peekaboo/4.11.0/peekaboo");
    path.is_file().then_some(path)
}

struct Share {
    source: Source,
    mic: bool,
    speaker: bool,
    control: Option<PathBuf>,
}
impl Share {
    fn select(sources: Vec<Source>, start: &Value, exe: Option<PathBuf>) -> Result<Self> {
        if start["op"] != "start" {
            return Err("Select a source first.".into());
        }
        let source = sources
            .into_iter()
            .find(|s| start["source"] == s.id)
            .ok_or("Source unavailable.")?;
        let control = if start["control"] == true {
            Some(
                exe.filter(|_| source.target.is_some())
                    .ok_or("Window control unavailable.")?,
            )
        } else {
            None
        };
        Ok(Self {
            source,
            mic: start["mic"] == true,
            speaker: start["speaker"] == true,
            control,
        })
    }
}

async fn dialogue(mut rx: mpsc::Receiver<Value>) -> Result<()> {
    let Some(first) = rx.recv().await else {
        return Ok(());
    };
    if first["op"] != "list" {
        return Err("Choose a sharing source.".into());
    }
    let sources = spawn_blocking(source::list)
        .await
        .map_err(|_| "Source listing failed.")??;
    let exe = peekaboo();
    let options: Vec<_> = sources.iter().map(|s| json!({
        "id":s.id, "kind":s.kind(), "label":s.label.chars().filter(|c| !c.is_control()).take(120).collect::<String>(),
        "control":s.target.is_some() && exe.is_some()
    })).collect();
    output(json!({"event":"sources","sources":options}));
    let Some(start) = rx.recv().await else {
        return Ok(());
    };
    let share = Share::select(sources, &start, exe)?;
    let url = endpoint()?;
    #[cfg(target_os = "macos")]
    let stop_key = crate::hotkey::StopKey::register();
    #[cfg(target_os = "macos")]
    let mut poll = time::interval(Duration::from_millis(60));
    let session = stream(share, rx, url, Source::capture, output);
    tokio::pin!(session);
    #[cfg(target_os = "macos")]
    if let Some(key) = stop_key {
        output(json!({"event":"shortcut","text":"⌃⌥Esc"}));
        loop {
            tokio::select! {
                _ = poll.tick() => if key.pressed() { return Ok(()); },
                result = &mut session => return result,
            }
        }
    }
    session.await
}

type Capture = fn(&Source) -> Result<Vec<u8>>;
async fn capture(source: Source, grab: Capture) -> Result<Vec<u8>> {
    spawn_blocking(move || grab(&source))
        .await
        .map_err(|_| "Screen capture failed.")?
}

struct Request {
    id: String,
    call: String,
    action: Action,
    frame: Arc<Vec<u8>>,
    expires: Instant,
}

impl Request {
    async fn apply(&self, share: &Share, grab: Capture) -> Result<String> {
        let exe = share.control.as_ref().ok_or("Control disabled.")?;
        let target = share.source.target.ok_or("Select a window.")?;
        let current = capture(share.source.clone(), grab).await?;
        // Live's meters move even while idle. Peekaboo compares the approved frame and both
        // hit areas against the new snapshot immediately before dispatch.
        if (current != *self.frame && !share.source.is_ableton()) || Instant::now() >= self.expires
        {
            return Err("Window changed or approval expired.".into());
        }
        control::perform(exe, target, &self.frame, self.action).await
    }
}

async fn stream(
    share: Share,
    mut rx: mpsc::Receiver<Value>,
    url: String,
    grab: Capture,
    emit: impl Fn(Value),
) -> Result<()> {
    let (ctrl, commands) = mpsc::unbounded_channel();
    let (media_tx, media_rx) = mpsc::channel(16);
    let (events, mut incoming) = mpsc::unbounded_channel();
    let mode = if share.control.is_some() {
        Mode::Control {
            ableton: share.source.is_ableton(),
        }
    } else {
        Mode::View
    };
    let network = live::share(url, mode, commands, media_rx, move |ev| {
        let _ = events.send(ev);
    });
    tokio::pin!(network);
    let shared = Arc::new(Shared::default());
    let open_mic = || {
        media::open_mic(shared.clone(), media_tx.clone())
            .map_err(|_| "Microphone unavailable. Check permissions or turn off Mic.")
    };
    let open_speaker = || {
        media::open_speaker(shared.clone())
            .map_err(|_| "Sound unavailable. Turn off Sound and retry.")
    };
    let mut speaker = share.speaker.then(open_speaker).transpose()?;
    let mut mic = share.mic.then(open_mic).transpose()?;
    let mut rate = shared.out_rate.load(Relaxed);
    let mut resampler = media::Resampler::new(24_000, rate.max(8_000));
    let mut ready = false;
    let mut deadline = Instant::now() + HEARTBEAT;
    let mut next = Instant::now();
    let mut sent = Instant::now();
    let mut frame: Option<Arc<Vec<u8>>> = None;
    let mut taking = None;
    let mut refresh_after_input = false;
    let mut serial = 0_u64;
    let mut pending: Option<Request> = None;
    type Execution<'a> = (
        String,
        String,
        futures_util::future::LocalBoxFuture<'a, (Request, String)>,
    );
    let mut applying: Option<Execution<'_>> = None;
    let reply = |id: &str, text: &str| {
        let _ = ctrl.send(Ctrl::Send(live::action_reply(id, text)));
    };
    let finish = |request: Request, text: &str| {
        emit(json!({"event":"result","id":request.id,"text":text}));
        reply(&request.call, text);
    };
    loop {
        tokio::select! {
            _ = time::sleep_until(deadline) => return Err("OpenCode stopped responding.".into()),
            _ = &mut network => return Err("Gemini Live disconnected. Check your API key and quota.".into()),
            _ = time::sleep_until(next), if ready && taking.is_none() => {
                taking = Some(Box::pin(capture(share.source.clone(), grab)));
            }
            result = async { taking.as_mut().unwrap().await }, if taking.is_some() => {
                taking = None;
                next = Instant::now() + Duration::from_secs(1);
                let jpeg = result?;
                if refresh_after_input || frame.as_deref() != Some(&jpeg) || sent.elapsed() >= Duration::from_secs(10) {
                    media_tx.try_send(live::frame_msg(&jpeg)).map_err(|_| "Stream stalled.")?;
                    if frame.is_none() {
                        emit(json!({"event":"status","text":"Live"}));
                        shared.mic.store(share.mic, Relaxed);
                    }
                    refresh_after_input = false;
                    frame = Some(Arc::new(jpeg));
                    sent = Instant::now();
                }
            }
            msg = rx.recv() => {
                let Some(msg) = msg else { return Ok(()) };
                match msg["op"].as_str() {
                    Some("ping") => deadline = Instant::now() + HEARTBEAT,
                    Some("audio") if frame.is_some() => {
                        match (msg["device"].as_str(), msg["on"].as_bool()) {
                            (Some("mic"), Some(true)) if mic.is_none() => {
                                mic = Some(open_mic()?);
                                shared.mic.store(true, Relaxed);
                            }
                            (Some("mic"), Some(false)) if mic.is_some() => {
                                // Release the hardware even if the rest of the share stays live.
                                drop(mic.take());
                                shared.mic.store(false, Relaxed);
                                media_tx.try_send(json!({"realtimeInput":{"audioStreamEnd":true}}))
                                    .map_err(|_| "Stream stalled.")?;
                            }
                            (Some("speaker"), Some(true)) if speaker.is_none() => {
                                speaker = Some(open_speaker()?);
                                rate = shared.out_rate.load(Relaxed);
                                resampler = media::Resampler::new(24_000, rate.max(8_000));
                            }
                            (Some("speaker"), Some(false)) => {
                                drop(speaker.take());
                                shared.playback.lock().unwrap().clear();
                            }
                            _ => {}
                        }
                    }
                    Some("text") if frame.is_some() => {
                        if let Some(s) = msg["text"].as_str().filter(|s| !s.trim().is_empty()) {
                            let _ = ctrl.send(Ctrl::Send(live::text_msg(s)));
                        }
                    }
                    Some("approve"|"deny") if applying.is_none() && pending.as_ref().is_some_and(|p| msg["id"] == p.id) => {
                        let p = pending.take().unwrap();
                        if msg["op"] == "deny" || Instant::now() >= p.expires {
                            finish(p, "Denied.");
                        } else {
                            let share = &share;
                            applying = Some((p.call.clone(), p.id.clone(), Box::pin(async move {
                                let text = p.apply(share, grab).await.unwrap_or_else(|e| e);
                                (p, text)
                            })));
                        }
                    }
                    Some("stop") => return Ok(()),
                    _ => {}
                }
            }
            _ = time::sleep_until(pending.as_ref().map_or(deadline, |p| p.expires)), if pending.is_some() => {
                finish(pending.take().unwrap(), "Approval expired.");
            }
            (p, text) = async { (&mut applying.as_mut().unwrap().2).await }, if applying.is_some() => {
                applying = None;
                finish(p, &text);
                // Discard any capture started before dispatch. Verify on a new frame.
                taking = None;
                refresh_after_input = true;
                next = Instant::now();
            }
            Some(ev) = incoming.recv() => match ev {
                Ev::Status(status) if status == "Live" => ready = true,
                Ev::Said(who,text) => emit(json!({"event":"transcript","who":who,"text":text})),
                Ev::TurnEnd => emit(json!({"event":"turn"})),
                Ev::Audio(pcm) if speaker.is_some() => {
                    let mut queue = shared.playback.lock().unwrap();
                    for s in pcm {
                        resampler.push(s as f32/32768.0, |v| if queue.len() < rate as usize * 12 { queue.push_back(v) });
                    }
                }
                Ev::Action {id, action} => {
                    let Some(action) = Action::parse(&action, share.source.is_ableton()) else {
                        reply(&id, "Unsupported action.");
                        continue;
                    };
                    let description = action.describe();
                    if let Some(frame) = &frame && !refresh_after_input && share.control.is_some() && pending.is_none() && applying.is_none() {
                        serial += 1;
                        let request = Request {id:serial.to_string(), call:id, action, frame:frame.clone(), expires:Instant::now()+APPROVAL};
                        emit(json!({"event":"action","id":request.id,"text":description}));
                        pending = Some(request);
                    } else { reply(&id, "Unavailable. Wait for the current action and a new frame."); }
                }
                Ev::Interrupted | Ev::AskCancelled(_) => {
                    let cancelled = if let Ev::AskCancelled(id) = ev { Some(id) } else {
                        shared.playback.lock().unwrap().clear();
                        emit(json!({"event":"turn"}));
                        None
                    };
                    if pending.as_ref().is_some_and(|p| cancelled.as_ref().is_none_or(|id| id == &p.call)) {
                        let p = pending.take().unwrap();
                        emit(json!({"event":"result","id":p.id,"text":"Cancelled."}));
                    }
                    if let Some((call,id,_)) = &applying && cancelled.as_ref().is_none_or(|c| c == call) {
                        emit(json!({"event":"result","id":id,"text":"Interrupted. Check the window."}));
                        applying = None;
                        taking = None;
                        refresh_after_input = true;
                        next = Instant::now();
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{accept_async, tungstenite::Message};

    fn fake_share() -> Share {
        Share {
            source: Source::window(45, 22, "Demo", "local.demo", "Test").unwrap(),
            control: Some(PathBuf::from("invalid-test-only")),
            mic: false,
            speaker: false,
        }
    }

    #[test]
    fn grants_are_opt_in_and_bound_to_one_window() {
        let start = json!({"op":"start","control":true,"source":"monitor:2"});
        let display = Source::monitor(2, "Mock".into(), "Unknown".into());
        assert!(Share::select(vec![display], &start, fake_share().control).is_err());
        assert!(Share::select(vec![fake_share().source], &start, None).is_err());
        let view = Share::select(
            vec![fake_share().source],
            &json!({"op":"start","source":"window:45:22","mic":"yes"}),
            fake_share().control,
        )
        .unwrap();
        assert!(!view.mic && !view.speaker && view.control.is_none());
    }

    #[test]
    fn invalid_input_and_stop_revoke_owner() {
        for input in [
            "",
            "garbage\n",
            "{\"op\":\"stop\"}\n{\"op\":\"start\"}\n",
            "{\"op\":\"list\"}",
        ] {
            let (tx, mut rx) = mpsc::channel(4);
            let (owner, mut closed) = oneshot::channel();
            read_commands(input.as_bytes(), tx, owner);
            assert!(rx.try_recv().is_err());
            assert_eq!(closed.try_recv(), Err(oneshot::error::TryRecvError::Closed));
        }
    }

    #[tokio::test]
    async fn stop_cancels_stalled_handshake_and_setup() {
        for setup in [false, true] {
            let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}", server.local_addr().unwrap());
            let (tx, rx) = mpsc::channel(4);
            let client = stream(
                fake_share(),
                rx,
                url,
                |_| panic!("premature capture"),
                |_| {},
            );
            let peer = async {
                let mut socket = server.accept().await.unwrap().0;
                if setup {
                    let mut ws = accept_async(socket).await.unwrap();
                    ws.next().await.unwrap().unwrap();
                    tx.send(json!({"op":"stop"})).await.unwrap();
                    let _ = ws.next().await;
                } else {
                    tx.send(json!({"op":"stop"})).await.unwrap();
                    // A readable socket can just be the client's pending upgrade request.
                    let _ = tokio::io::copy(&mut socket, &mut tokio::io::sink()).await;
                }
            };
            let (result, _) =
                time::timeout(Duration::from_secs(2), async { tokio::join!(client, peer) })
                    .await
                    .unwrap();
            result.unwrap();
        }
    }

    #[tokio::test]
    async fn lost_parent_heartbeat_stops_without_waiting_for_server() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", server.local_addr().unwrap());
        let (_tx, rx) = mpsc::channel(4);
        let client = stream(
            fake_share(),
            rx,
            url,
            |_| panic!("premature capture"),
            |_| {},
        );
        let result = time::timeout(HEARTBEAT + Duration::from_secs(2), client)
            .await
            .unwrap();
        assert!(result.unwrap_err().contains("OpenCode stopped responding"));
    }

    #[tokio::test]
    async fn mock_view_and_approval_protocol() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", server.local_addr().unwrap());
        let (tx, rx) = mpsc::channel(8);
        let (log, mut messages) = mpsc::unbounded_channel();
        let client = stream(
            fake_share(),
            rx,
            url,
            |_| Ok(vec![1, 2, 3]),
            |v| log.send(v).unwrap(),
        );
        let peer = async {
            let mut ws = accept_async(server.accept().await.unwrap().0)
                .await
                .unwrap();
            let parse = |msg: Message| serde_json::from_slice::<Value>(&msg.into_data()).unwrap();
            let wire = |v: Value| Message::Text(v.to_string().into());
            let setup = parse(ws.next().await.unwrap().unwrap());
            assert_eq!(
                setup["setup"]["tools"][0]["functionDeclarations"][0]["name"],
                "window_action"
            );
            ws.send(wire(json!({"setupComplete":{}}))).await.unwrap();
            assert_eq!(
                parse(ws.next().await.unwrap().unwrap()),
                live::frame_msg(&[1, 2, 3])
            );
            assert_eq!(messages.recv().await.unwrap()["text"], "Live");
            tx.send(json!({"op":"text","text":"read"})).await.unwrap();
            assert_eq!(
                parse(ws.next().await.unwrap().unwrap()),
                live::text_msg("read")
            );
            ws.send(wire(
                json!({"serverContent":{"outputTranscription":{"text":"Hi"},"turnComplete":true}}),
            ))
            .await
            .unwrap();
            assert_eq!(messages.recv().await.unwrap()["text"], "Hi");
            assert_eq!(messages.recv().await.unwrap()["event"], "turn");
            let call = |id| {
                wire(
                    json!({"toolCall":{"functionCalls":[{"id":id,"name":"window_action","args":{"kind":"click","x":40,"y":10}}]}}),
                )
            };
            ws.send(call("a")).await.unwrap();
            let req = messages.recv().await.unwrap();
            assert_eq!(req["event"], "action");
            tx.send(json!({"op":"approve","id":"a"})).await.unwrap();
            tx.send(json!({"op":"deny","id":req["id"]})).await.unwrap();
            assert_eq!(
                parse(ws.next().await.unwrap().unwrap()),
                live::action_reply("a", "Denied.")
            );
            assert_eq!(messages.recv().await.unwrap()["event"], "result");
            ws.send(call("b")).await.unwrap();
            let next = messages.recv().await.unwrap();
            assert_ne!(req["id"], next["id"]);
            ws.send(wire(json!({"toolCallCancellation":{"ids":["b"]}})))
                .await
                .unwrap();
            assert_eq!(messages.recv().await.unwrap()["text"], "Cancelled.");
            tx.send(json!({"op":"stop"})).await.unwrap();
            let _ = ws.next().await;
        };
        let (result, _) =
            time::timeout(Duration::from_secs(3), async { tokio::join!(client, peer) })
                .await
                .unwrap();
        result.unwrap();
    }

    #[tokio::test]
    async fn changed_frame_cancels_approval() {
        let req = Request {
            id: "1".into(),
            call: "2".into(),
            action: Action::Scroll("up"),
            frame: Arc::new(vec![1]),
            expires: Instant::now() + APPROVAL,
        };
        let err = req.apply(&fake_share(), |_| Ok(vec![2])).await.unwrap_err();
        assert!(err.contains("changed"));
    }
}
