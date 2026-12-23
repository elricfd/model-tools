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
        .args([
            verb,
            "--no-remote",
            "--json",
            "--pid",
            &pid.to_string(),
            "--window-id",
            &window.to_string(),
        ]);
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

#[derive(PartialEq, Debug)]
pub enum Action {
    Click(u32, u32),
    Scroll(&'static str),
}
impl Action {
    pub fn parse(value: &Value) -> Option<Self> {
        let fields = value.as_object()?.len();
        let axis = |name: &str| {
            value[name]
                .as_u64()
                .filter(|n| *n <= 1000)
                .map(|n| n as u32)
        };
        match (value["kind"].as_str()?, fields) {
            ("click", 3) => Some(Self::Click(axis("x")?, axis("y")?)),
            ("scroll_up", 1) => Some(Self::Scroll("up")),
            ("scroll_down", 1) => Some(Self::Scroll("down")),
            _ => None,
        }
    }

    fn point(&self, w: u32, h: u32) -> (u32, u32) {
        let (x, y) = match self {
            Self::Click(x, y) => (*x, *y),
            Self::Scroll(_) => (500, 500),
        };
        ((x * w / 1000).min(w - 1), (y * h / 1000).min(h - 1))
    }
}

fn receipt(reply: &Value, target: (u32, u32)) -> Option<(&str, u32, u32)> {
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
    Some((id, dimension(0, "width")?, dimension(1, "height")?))
}

fn matches_frame(old: &[u8], new: &[u8], w: u32, h: u32, point: (u32, u32)) -> bool {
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
    let patch = |img: &image::DynamicImage| {
        let x = point.0.saturating_sub(24) * img.width() / w;
        let y = point.1.saturating_sub(24) * img.height() / h;
        let right = (point.0 + 24).min(w) * img.width() / w;
        let bottom = (point.1 + 24).min(h) * img.height() / h;
        img.crop_imm(x, y, right - x, bottom - y)
    };
    similar(patch(&a), patch(&b)) && similar(a, b)
}

pub async fn perform(
    exe: &Path,
    target: (u32, u32),
    jpeg: &[u8],
    action: &Value,
) -> Result<String, String> {
    let action = Action::parse(action).ok_or("Unsupported background action.")?;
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
    let (id, w, h) = receipt(&reply, target).ok_or(STALE)?;
    let point = action.point(w, h);
    let previous = jpeg.to_vec();
    let compare = tokio::task::spawn_blocking(move || {
        let Ok(current) = fs::read(path) else {
            return false;
        };
        matches_frame(&previous, &current, w, h, point)
    });
    if !matches!(timeout(Duration::from_secs(2), compare).await, Ok(Ok(true)))
        || start.elapsed() > Duration::from_secs(5)
    {
        return Err(STALE.into());
    }
    let mut input = match action {
        Action::Click(..) => command(exe, &dir.0, target, "click"),
        Action::Scroll(direction) => {
            let mut scroll = command(exe, &dir.0, target, "scroll");
            scroll.args(["--direction", direction, "--amount", "1"]);
            scroll
        }
    };
    input.args([
        "--snapshot",
        id,
        "--at",
        &format!("{},{}", point.0, point.1),
    ]);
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
            assert!(Action::parse(&invalid).is_none());
        }
        let click = Action::parse(&json!({"kind":"click","x":300,"y":1000})).unwrap();
        assert_eq!(click.point(640, 480), (192, 479));
        assert_eq!(Action::Scroll("up").point(640, 480), (320, 240));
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
        assert!(matches_frame(&old, &old, 320, 240, (160, 120)));
        for x in 150..170 {
            for y in 110..130 {
                pic.put_pixel(x, y, image::Luma([255]));
            }
        }
        assert!(!matches_frame(&old, &encode(&pic), 320, 240, (160, 120)));
        assert!(!matches_frame(&old, &old, 640, 480, (160, 120)));
    }
}
