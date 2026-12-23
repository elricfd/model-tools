//! Screen frames, microphone and speakers.
use crate::{Shared, live};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde_json::{Value, json};
use std::{
    sync::{Arc, atomic::Ordering::Relaxed},
    time::{Duration, Instant},
};
use tokio::sync::mpsc::Sender;
use xcap::image::{DynamicImage, codecs::jpeg::JpegEncoder, imageops::FilterType};

const FRAME_WIDTH: u32 = 1536;
/// An unchanged screen is still resent this often, which also keeps the session from idling out.
const KEEPALIVE: Duration = Duration::from_secs(15);

pub fn monitor_names() -> Vec<String> {
    let all = xcap::Monitor::all().unwrap_or_default();
    all.iter().map(|m| m.friendly_name().or_else(|_| m.name()).unwrap_or("Monitor".into())).collect()
}

/// Where to look when capture fails. xcap only logs, and does not report, a missing macOS permission.
const CAPTURE_HINT: &str = if cfg!(target_os = "macos") {
    " (allow Screen Recording for the app or terminal that started this, in System Settings > Privacy & Security)"
} else if cfg!(target_os = "linux") {
    " (on Wayland, capture goes through the GNOME Shell, desktop portal or wlroots screenshot interface, so one of them must be available; X11 always works)"
} else {
    ""
};

/// JPEG of one monitor. `max_width` of None keeps full resolution.
pub fn capture(index: usize, max_width: Option<u32>) -> Result<Vec<u8>, String> {
    let fail = |e: xcap::XCapError| format!("{e}{CAPTURE_HINT}");
    let all = xcap::Monitor::all().map_err(fail)?;
    let monitor = all.get(index).ok_or("that monitor is no longer connected")?;
    let mut img = DynamicImage::ImageRgba8(monitor.capture_image().map_err(fail)?);
    if let Some(w) = max_width.filter(|w| img.width() > *w) {
        img = img.resize(w, u32::MAX, FilterType::Triangle);
    }
    let mut jpeg = vec![];
    JpegEncoder::new_with_quality(&mut jpeg, 75)
        .encode_image(&img.to_rgb8())
        .map_err(|e| e.to_string())?;
    Ok(jpeg)
}

/// Sends about one frame a second (the API maximum) while sharing is on. Ends when `tx` closes.
pub fn stream_screen(shared: Arc<Shared>, tx: Sender<Value>) {
    let mut last = (vec![], Instant::now());
    while !tx.is_closed() {
        let began = Instant::now();
        if shared.screen.load(Relaxed) {
            match capture(shared.monitor.load(Relaxed), Some(FRAME_WIDTH)) {
                Ok(jpeg) => {
                    // Checked again: sharing may have been switched off during the capture.
                    if shared.screen.load(Relaxed) && (jpeg != last.0 || last.1.elapsed() > KEEPALIVE) {
                        let _ = tx.try_send(live::frame_msg(&jpeg));
                        last = (jpeg, Instant::now());
                    }
                    shared.capture_error.lock().unwrap().take();
                }
                Err(e) => *shared.capture_error.lock().unwrap() = Some(e),
            }
        }
        std::thread::sleep(Duration::from_secs(1).saturating_sub(began.elapsed()));
    }
}

// ponytail: averaging/linear resampler, fine for speech; use the `rubato` crate if music or noise matters.
pub struct Resampler { from: u32, to: u32, phase: u32, sum: f32, count: f32, prev: f32 }

impl Resampler {
    pub fn new(from: u32, to: u32) -> Self {
        Self { from, to, phase: 0, sum: 0.0, count: 0.0, prev: 0.0 }
    }

    pub fn push(&mut self, s: f32, mut out: impl FnMut(f32)) {
        self.phase += self.to;
        if self.from >= self.to {
            self.sum += s;
            self.count += 1.0;
            if self.phase >= self.from {
                self.phase -= self.from;
                out(self.sum / self.count);
                (self.sum, self.count) = (0.0, 0.0);
            }
        } else {
            while self.phase >= self.from {
                self.phase -= self.from;
                let t = 1.0 - self.phase as f32 / self.to as f32;
                out(self.prev + (s - self.prev) * t);
            }
            self.prev = s;
        }
    }
}

/// Opens the default microphone. Keep the returned stream alive to keep recording.
pub fn open_mic(shared: Arc<Shared>, tx: Sender<Value>) -> Result<cpal::Stream, String> {
    let dev = cpal::default_host().default_input_device().ok_or("no microphone found")?;
    let cfg = dev.default_input_config().map_err(|e| e.to_string())?.config();
    let channels = cfg.channels as usize;
    let mut rs = Resampler::new(cfg.sample_rate, 16_000);
    let (mut chunk, mut was_on) = (Vec::<i16>::new(), false);
    let stream = dev.build_input_stream(cfg, move |data: &[f32], _: &_| {
        // Without headphones the model would hear itself, so the mic pauses while it speaks.
        let on = shared.mic.load(Relaxed) && (shared.headphones.load(Relaxed) || !shared.speaking());
        if on {
            for frame in data.chunks(channels) {
                let mono = frame.iter().sum::<f32>() / channels as f32;
                rs.push(mono, |s| chunk.push((s.clamp(-1.0, 1.0) * 32767.0) as i16));
            }
            if chunk.len() >= 640 {
                let _ = tx.try_send(live::audio_msg(&chunk)); // 40 ms
                chunk.clear();
            }
        } else if was_on {
            chunk.clear();
            let _ = tx.try_send(json!({"realtimeInput": {"audioStreamEnd": true}}));
        }
        was_on = on;
    }, |_| {}, None).map_err(|e| e.to_string())?;
    stream.play().map_err(|e| e.to_string())?;
    Ok(stream)
}

pub fn open_speaker(shared: Arc<Shared>) -> Result<cpal::Stream, String> {
    let dev = cpal::default_host().default_output_device().ok_or("no speakers found")?;
    let cfg = dev.default_output_config().map_err(|e| e.to_string())?.config();
    let channels = cfg.channels as usize;
    shared.out_rate.store(cfg.sample_rate, Relaxed);
    let stream = dev.build_output_stream(cfg, move |data: &mut [f32], _: &_| {
        let mut queue = shared.playback.lock().unwrap();
        if !queue.is_empty() {
            shared.mark_speaking();
        }
        for frame in data.chunks_mut(channels) {
            frame.fill(queue.pop_front().unwrap_or(0.0));
        }
    }, |_| {}, None).map_err(|e| e.to_string())?;
    stream.play().map_err(|e| e.to_string())?;
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampler_keeps_duration_and_level() {
        for (from, to) in [(48_000, 16_000), (44_100, 16_000), (24_000, 48_000), (24_000, 44_100), (8_000, 16_000)] {
            let mut rs = Resampler::new(from, to);
            let mut out = vec![];
            for _ in 0..from {
                rs.push(0.5, |s| out.push(s));
            }
            assert!((out.len() as i64 - to as i64).abs() <= 1, "{from}->{to}: {}", out.len());
            assert!((out.last().unwrap() - 0.5).abs() < 1e-3);
        }
    }

    /// Needs a desktop session. Nothing is saved or sent.
    #[test]
    #[ignore = "captures the live display"]
    fn captures_a_real_frame() {
        let began = Instant::now();
        let jpeg = capture(0, Some(FRAME_WIDTH)).unwrap();
        println!("frame: {} KB in {:?}", jpeg.len() / 1024, began.elapsed());
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8]);
    }

    /// Plays silence, and only reads the microphone's settings without opening it.
    #[test]
    #[ignore = "requires real audio devices"]
    fn audio_devices_are_usable() {
        let shared = Arc::<Shared>::default();
        let _stream = open_speaker(shared.clone()).unwrap();
        assert!(shared.out_rate.load(Relaxed) >= 8_000);
        let mic = cpal::default_host().default_input_device().map(|d| d.default_input_config());
        println!("speaker {} Hz, mic {mic:?}", shared.out_rate.load(Relaxed));
    }
}
