//! One approved background action using Peekaboo 4.11's exact-window receipt.
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

const STALE: &str = "Window changed or could not be verified. Request a new frame and approval.";
const UNKNOWN: &str =
    "Background action unconfirmed. Inspect a new frame before any further action.";

struct PrivateDir(PathBuf);
impl PrivateDir {
    fn new() -> Result<Self, String> {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| STALE)?
            .as_nanos();
        let path = std::env::temp_dir().join(format!("screenlive-{}-{nonce}", std::process::id()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&path)
            .map_err(|_| "Could not create private capture directory.")?;
        Ok(Self(path))
    }
}
impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn command(exe: &Path, home: &Path, (pid, window): (u32, u32), verb: &str) -> Command {
    let mut cmd = Command::new(exe);
    // Both invocations use one private, disk-backed snapshot store. Never delegate to a daemon.
    cmd.env_clear()
        .env("HOME", home)
        .env("CFFIXED_USER_HOME", home)
        .env("TMPDIR", home)
        .current_dir(home)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .args([verb, "--no-remote", "--json"]);
    // Peekaboo drag accepts only a pinned snapshot, never a second selector.
    if verb != "drag" {
        cmd.args([
            "--pid",
            &pid.to_string(),
            "--window-id",
            &window.to_string(),
        ]);
    }
    cmd
}

async fn run(mut cmd: Command) -> Option<Value> {
    let mut child = cmd.spawn().ok()?;
    let mut data = Vec::new();
    const LIMIT: u64 = 256 * 1024;
    let len = child
        .stdout
        .take()?
        .take(LIMIT + 1)
        .read_to_end(&mut data)
        .await
        .ok()?;
    if len > LIMIT as usize || !child.wait().await.ok()?.success() {
        return None;
    }
    let reply: Value = serde_json::from_slice(&data).ok()?;
    (reply["success"] == true).then_some(reply)
}

// Only these fixed chords are available, and only for a verified Live window.
const LIVE_COMMANDS: &[(&str, &str, &str)] = &[
    ("ableton_audio_track", "cmd+t", "Insert audio track"),
    ("ableton_midi_track", "cmd+shift+t", "Insert MIDI track"),
    (
        "ableton_return_track",
        "cmd+option+t",
        "Insert return track",
    ),
    (
        "ableton_midi_clip",
        "cmd+shift+m",
        "Insert MIDI clip at selection",
    ),
    ("ableton_toggle_browser", "cmd+option+b", "Toggle browser"),
    ("ableton_toggle_view", "tab", "Switch Session / Arrangement"),
];

pub fn kinds(ableton: bool) -> Vec<&'static str> {
    let mut kinds = vec!["click", "double_click", "drag", "scroll_up", "scroll_down"];
    if ableton {
        kinds.extend(LIVE_COMMANDS.iter().map(|c| c.0));
    }
    kinds
}

type Point = (u32, u32);
#[derive(PartialEq, Debug, Clone, Copy)]
pub enum Action {
    Click(Point, bool),
    Drag(Point, Point),
    Scroll(&'static str),
    Ableton(usize),
}

impl Action {
    pub fn parse(value: &Value, ableton: bool) -> Option<Self> {
        let fields = value.as_object()?.len();
        let axis = |name: &str| {
            value[name]
                .as_u64()
                .filter(|n| *n <= 1000)
                .map(|n| n as u32)
        };
        let point = || Some((axis("x")?, axis("y")?));
        match (value["kind"].as_str()?, fields) {
            ("click", 3) => Some(Self::Click(point()?, false)),
            ("double_click", 3) => Some(Self::Click(point()?, true)),
            ("drag", 5) => {
                let (from, to) = (point()?, (axis("end_x")?, axis("end_y")?));
                (from != to).then_some(Self::Drag(from, to))
            }
            ("scroll_up", 1) => Some(Self::Scroll("up")),
            ("scroll_down", 1) => Some(Self::Scroll("down")),
            (name, 1) if ableton => LIVE_COMMANDS
                .iter()
                .position(|c| c.0 == name)
                .map(Self::Ableton),
            _ => None,
        }
    }

    pub fn describe(self) -> String {
        let pos = |(x, y): Point| format!("{:.1}%, {:.1}%", x as f32 / 10.0, y as f32 / 10.0);
        match self {
            Self::Click(p, false) => format!("Click at {}", pos(p)),
            Self::Click(p, true) => format!("Double-click at {}", pos(p)),
            Self::Drag(from, to) => format!("Drag from {} to {}", pos(from), pos(to)),
            Self::Scroll(dir) => format!("Scroll {dir}"),
            Self::Ableton(i) => {
                let (_, chord, label) = LIVE_COMMANDS[i];
                format!("Ableton Live · {label} ({chord})")
            }
        }
    }

    fn points(self, w: u32, h: u32) -> (Point, Option<Point>) {
        let scale = |(x, y): Point| ((x * w / 1000).min(w - 1), (y * h / 1000).min(h - 1));
        match self {
            Self::Click(p, _) => (scale(p), None),
            Self::Drag(from, to) => (scale(from), Some(scale(to))),
            _ => (scale((500, 500)), None),
        }
    }

    fn input(self, exe: &Path, dir: &Path, target: (u32, u32), snap: &Snapshot) -> Option<Command> {
        let (point, end) = self.points(snap.w, snap.h);
        let make = |verb| command(exe, dir, target, verb);
        let mut cmd = match self {
            Self::Click(_, double) => {
                let mut cmd = make("click");
                if double {
                    cmd.arg("--double");
                }
                cmd
            }
            Self::Scroll(direction) => {
                let mut cmd = make("scroll");
                cmd.args(["--direction", direction, "--amount", "1"]);
                cmd
            }
            Self::Drag(_, _) => {
                let (x, y) = snap.origin?;
                let global = |p: Point| format!("{},{}", x + p.0 as i32, y + p.1 as i32);
                let end = end?;
                if point == end {
                    return None;
                }
                let mut cmd = make("drag");
                cmd.args(["--from", &global(point), "--to", &global(end)]);
                cmd
            }
            Self::Ableton(i) => {
                let mut cmd = make("press");
                cmd.args(["--key", LIVE_COMMANDS[i].1]);
                cmd
            }
        };
        if matches!(self, Self::Click(..) | Self::Scroll(_)) {
            cmd.args(["--at", &format!("{},{}", point.0, point.1)]);
        }
        cmd.args(["--snapshot", snap.id]);
        Some(cmd)
    }
}

struct Snapshot<'a> {
    id: &'a str,
    w: u32,
    h: u32,
    origin: Option<(i32, i32)>,
}

fn receipt(reply: &Value, target: (u32, u32)) -> Option<Snapshot<'_>> {
    let r = &reply["target_receipt"];
    let data = &reply["data"];
    let [file] = data["files"].as_array()?.as_slice() else {
        return None;
    };
    let [obs] = data["observations"].as_array()?.as_slice() else {
        return None;
    };
    let id = data["snapshot_id"].as_str()?;
    let suffix = id.strip_prefix("ps1_")?;
    if r["pid"] != target.0
        || r["window_id"] != target.1
        || r["process_start_identity"].as_u64()? == 0
        || file["window_id"] != target.1
        || !obs["warnings"].as_array()?.is_empty()
        || suffix.len() != 32
        || !suffix
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return None;
    }
    let coords = &obs["coordinates"];
    // CGRect encodes as [[originX,originY],[width,height]]. The CLI defaults to 1x.
    let dimension = |index: usize, key: &str| {
        let points = coords["logical_bounds"][1][index].as_f64()?;
        let pixels = coords["image_size_pixels"][key].as_f64()?;
        ((1.0..=16384.0).contains(&pixels) && points == pixels && points.fract() == 0.0)
            .then_some(points as u32)
    };
    let offset = |index: usize| {
        let n = coords["logical_bounds"][0][index].as_f64()?;
        (n.abs() <= 1_000_000.0 && n.fract() == 0.0).then_some(n as i32)
    };
    Some(Snapshot {
        id,
        w: dimension(0, "width")?,
        h: dimension(1, "height")?,
        origin: offset(0).zip(offset(1)),
    })
}

fn matches_frame(old: &[u8], new: &[u8], w: u32, h: u32, point: Point, end: Option<Point>) -> bool {
    let decode =
        |bytes: &[u8]| image::load_from_memory_with_format(bytes, image::ImageFormat::Jpeg);
    let (Ok(a), Ok(b)) = (decode(old), decode(new)) else {
        return false;
    };
    if (b.width(), b.height()) != (w, h) || (a.width() * h).abs_diff(a.height() * w) > w.max(h) {
        return false;
    }
    // Different JPEG encoders and Retina scales. Compare the whole frame and a patch at the hit.
    let similar = |a: image::DynamicImage, b: image::DynamicImage| {
        let a = a.thumbnail_exact(48, 48).to_rgb8();
        let b = b.thumbnail_exact(48, 48).to_rgb8();
        a.iter()
            .zip(b.iter())
            .map(|(x, y)| x.abs_diff(*y) as usize)
            .sum::<usize>()
            <= 12 * a.len()
    };
    let patch = |img: &image::DynamicImage, point: Point| {
        let x = point.0.saturating_sub(24) * img.width() / w;
        let y = point.1.saturating_sub(24) * img.height() / h;
        let right = (point.0 + 24).min(w) * img.width() / w;
        let bottom = (point.1 + 24).min(h) * img.height() / h;
        img.crop_imm(x, y, right - x, bottom - y)
    };
    let unchanged = |p| similar(patch(&a, p), patch(&b, p));
    unchanged(point) && end.is_none_or(unchanged) && similar(a, b)
}

pub async fn perform(
    exe: &Path,
    target: (u32, u32),
    jpeg: &[u8],
    action: Action,
) -> Result<String, String> {
    if !exe.is_absolute()
        || target.0 == 0
        || target.0 > i32::MAX as u32
        || target.1 == 0
        || jpeg.is_empty()
    {
        return Err(STALE.into());
    }
    let dir = PrivateDir::new()?;
    let path = dir.0.join("window.jpg");
    let start = Instant::now();
    let mut see = command(exe, &dir.0, target, "see");
    see.args([
        "--no-elements",
        "--format",
        "jpg",
        "--timeout",
        "3s",
        "--path",
    ])
    .arg(&path);
    let reply = timeout(Duration::from_secs(4), run(see))
        .await
        .ok()
        .flatten()
        .ok_or("Window capture failed. Check local Peekaboo permissions.")?;
    let snap = receipt(&reply, target).ok_or(STALE)?;
    let (w, h) = (snap.w, snap.h);
    let (point, end) = action.points(w, h);
    let previous = jpeg.to_vec();
    let compare = tokio::task::spawn_blocking(move || {
        let Ok(current) = fs::read(path) else {
            return false;
        };
        matches_frame(&previous, &current, w, h, point, end)
    });
    if !matches!(timeout(Duration::from_secs(2), compare).await, Ok(Ok(true)))
        || start.elapsed() > Duration::from_secs(5)
    {
        return Err(STALE.into());
    }
    let input = action.input(exe, &dir.0, target, &snap).ok_or(STALE)?;
    let result = timeout(Duration::from_secs(4), run(input))
        .await
        .ok()
        .flatten()
        .ok_or(UNKNOWN)?;
    let r = &result["target_receipt"];
    if r["pid"] != target.0
        || r["window_id"] != target.1
        || r["process_start_identity"] != reply["target_receipt"]["process_start_identity"]
    {
        return Err(UNKNOWN.into());
    }
    match result["outcome"]["state"].as_str() {
        Some("confirmed_change") => Ok("Background action confirmed.".into()),
        Some("confirmed_no_change") => Ok("No change reported.".into()),
        Some("dispatched_unverified") => {
            Ok("Input dispatched. Verify the effect on the next frame.".into())
        }
        _ => Err(UNKNOWN.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_single_window_relative_actions() {
        for invalid in [
            json!({"kind":"click","x":-1,"y":1}),
            json!({"kind":"click","x":1,"y":1001}),
            json!({"kind":"click","x":1,"y":2,"foreground":true}),
            json!({"kind":"scroll_down","amount":99}),
            json!({"kind":"type"}),
        ] {
            assert!(Action::parse(&invalid, true).is_none());
        }
        let click = Action::parse(&json!({"kind":"click","x":300,"y":1000}), false).unwrap();
        assert_eq!(click.points(640, 480).0, (192, 479));
        assert_eq!(Action::Scroll("up").points(640, 480).0, (320, 240));
    }

    fn args(action: Action, origin: Option<(i32, i32)>) -> Vec<String> {
        let snap = Snapshot {
            id: "fresh",
            w: 800,
            h: 400,
            origin,
        };
        let cmd = action
            .input(Path::new("stub"), Path::new("."), (12, 34), &snap)
            .unwrap();
        cmd.as_std()
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect()
    }

    #[test]
    fn named_chords_are_restricted_to_live() {
        for (name, key, label) in LIVE_COMMANDS {
            let json = json!({"kind":name});
            assert!(Action::parse(&json, false).is_none());
            let action = Action::parse(&json, true).unwrap();
            assert!(action.describe().contains(label));
            let cmd = args(action, None);
            assert_eq!(
                cmd,
                [
                    "press",
                    "--no-remote",
                    "--json",
                    "--pid",
                    "12",
                    "--window-id",
                    "34",
                    "--key",
                    key,
                    "--snapshot",
                    "fresh"
                ]
            );
            assert!(!kinds(false).contains(name));
            assert!(kinds(true).contains(name));
        }
        for bad in [
            json!({"kind":"ableton_midi_track","key":"cmd+q"}),
            json!({"kind":"press","key":"cmd+t"}),
            json!({"kind":"ableton_delete"}),
        ] {
            assert!(Action::parse(&bad, true).is_none());
        }
    }

    #[test]
    fn drags_use_one_snapshot_and_both_window_relative_endpoints() {
        let mut raw = json!({"kind":"drag","x":0,"y":250,"end_x":1000,"end_y":1000});
        let action = Action::parse(&raw, false).unwrap();
        assert_eq!(
            args(action, Some((-500, 200))),
            [
                "drag",
                "--no-remote",
                "--json",
                "--from",
                "-500,300",
                "--to",
                "299,599",
                "--snapshot",
                "fresh"
            ]
        );
        let snap = Snapshot {
            id: "fresh",
            w: 800,
            h: 400,
            origin: None,
        };
        assert!(
            action
                .input(Path::new("stub"), Path::new("."), (1, 2), &snap)
                .is_none()
        );
        raw["end_y"] = json!(1001);
        assert!(Action::parse(&raw, true).is_none());
        raw["end_y"] = json!(250);
        raw["end_x"] = json!(0);
        assert!(Action::parse(&raw, true).is_none());
        let double = Action::parse(&json!({"kind":"double_click","x":500,"y":500}), false).unwrap();
        assert_eq!(
            args(double, None),
            [
                "click",
                "--no-remote",
                "--json",
                "--pid",
                "12",
                "--window-id",
                "34",
                "--double",
                "--at",
                "400,200",
                "--snapshot",
                "fresh"
            ]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mock_peekaboo_uses_the_same_snapshot_and_window_for_a_track_request() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = PrivateDir::new().unwrap();
        let exe = tmp.0.join("fake");
        let image = image::GrayImage::new(80, 60);
        let mut jpeg = vec![];
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode_image(&image)
            .unwrap();
        fs::write(tmp.0.join("sample.jpg"), &jpeg).unwrap();
        fs::write(&exe,r#"#!/bin/sh
set -eu
case "$1" in
see)
  for p in "$@"; do path=$p; done
  /bin/cp "${0%/*}/sample.jpg" "$path"
  echo '{"success":true,"target_receipt":{"pid":12,"window_id":34,"process_start_identity":56},"data":{"snapshot_id":"ps1_0123456789abcdef0123456789abcdef","files":[{"window_id":34}],"observations":[{"warnings":[],"coordinates":{"logical_bounds":[[0,0],[80,60]],"image_size_pixels":{"width":80,"height":60}}}]}}'
  ;;
press)
  test "$*" = "press --no-remote --json --pid 12 --window-id 34 --key cmd+shift+t --snapshot ps1_0123456789abcdef0123456789abcdef"
  echo '{"success":true,"target_receipt":{"pid":12,"window_id":34,"process_start_identity":56},"outcome":{"state":"confirmed_change"}}'
  ;;
*) exit 1 ;;
esac
"#).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        let action = Action::parse(&json!({"kind":"ableton_midi_track"}), true).unwrap();
        assert_eq!(
            perform(&exe, (12, 34), &jpeg, action).await.unwrap(),
            "Background action confirmed."
        );
        assert_eq!(
            perform(&exe, (12, 99), &jpeg, action).await.unwrap_err(),
            STALE
        );
    }

    #[test]
    fn requires_concrete_matching_snapshot() {
        let mut reply = json!({
            "target_receipt":{"pid":22,"window_id":3,"process_start_identity":42},
            "data":{"snapshot_id":"ps1_0123456789abcdef0123456789abcdef",
            "files":[{"window_id":3}],"observations":[{"warnings":[],"coordinates":{
               "logical_bounds":[[-200,5],[640,480]], "image_size_pixels":{"width":640,"height":480}
            }}]}
        });
        assert!(receipt(&reply, (22, 3)).is_some());
        assert!(receipt(&reply, (22, 4)).is_none());
        assert!(receipt(&reply, (23, 3)).is_none());
        reply["data"]["snapshot_id"] = json!("latest");
        assert!(receipt(&reply, (22, 3)).is_none());
    }

    #[test]
    fn local_change_blocks_click_even_when_rest_is_identical() {
        let encode = |pic: &image::GrayImage| {
            let mut jpeg = Vec::new();
            image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
                .encode_image(pic)
                .unwrap();
            jpeg
        };
        let mut pic = image::GrayImage::new(320, 240);
        let old = encode(&pic);
        assert!(matches_frame(&old, &old, 320, 240, (160, 120), None));
        for x in 150..170 {
            for y in 110..130 {
                pic.put_pixel(x, y, image::Luma([255]));
            }
        }
        assert!(!matches_frame(
            &old,
            &encode(&pic),
            320,
            240,
            (160, 120),
            None
        ));
        assert!(!matches_frame(&old, &old, 640, 480, (160, 120), None));
        // A moving meter away from the target is fine. Movement under a drop target isn't.
        assert!(matches_frame(&old, &encode(&pic), 320, 240, (25, 25), None));
        assert!(!matches_frame(
            &old,
            &encode(&pic),
            320,
            240,
            (25, 25),
            Some((160, 120))
        ));
    }
}
