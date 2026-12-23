//! Capture only the source selected in the picker. Never resolve by list position.
use image::{DynamicImage, RgbaImage, codecs::jpeg::JpegEncoder, imageops::FilterType};

const WIDTH: u32 = 1536;
const GONE: &str = "Shared source unavailable or changed. Select it again.";

#[derive(Clone, Debug)]
pub struct Source {
    pub id: String,
    pub label: String,
    pub target: Option<(u32, u32)>,
    owner: String,
}

impl Source {
    pub(crate) fn monitor(id: u32, label: String, owner: String) -> Self {
        Self {
            id: format!("monitor:{id}"),
            label,
            target: None,
            owner,
        }
    }

    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn window(pid: u32, id: u32, app: &str, bundle: &str, title: &str) -> Option<Self> {
        let title = title.trim();
        if pid == 0
            || pid == std::process::id()
            || id == 0
            || title.is_empty()
            || [app, bundle, title].iter().any(|s| {
                let s = s.to_lowercase();
                s.contains("opencode") || s.contains("screenlive")
            })
        {
            return None;
        }
        Some(Self {
            id: format!("window:{pid}:{id}"),
            label: format!("{app} · {title}"),
            target: Some((pid, id)),
            owner: format!("{bundle}/{app}"),
        })
    }

    pub fn is_ableton(&self) -> bool {
        self.target.is_some() && self.owner.starts_with("com.ableton.live/")
    }

    pub fn kind(&self) -> &'static str {
        if self.target.is_some() {
            "window"
        } else {
            "monitor"
        }
    }

    // A window can change its title while the user navigates.
    fn matches(&self, other: &Self) -> bool {
        self.id == other.id && self.target == other.target && self.owner == other.owner
    }

    pub fn capture(&self) -> Result<Vec<u8>, String> {
        let frame = platform::capture(self)?;
        // Discard a frame if ownership changed while the OS was capturing.
        if !list()?.iter().any(|s| self.matches(s)) {
            return Err(GONE.into());
        }
        jpeg(frame)
    }
}

pub fn list() -> Result<Vec<Source>, String> {
    platform::list()
}

fn jpeg(frame: RgbaImage) -> Result<Vec<u8>, String> {
    let mut image = DynamicImage::ImageRgba8(frame);
    if image.width() > WIDTH {
        image = image.resize(WIDTH, u32::MAX, FilterType::Triangle);
    }
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 75)
        .encode_image(&image.to_rgb8())
        .map_err(|e| e.to_string())?;
    Ok(bytes)
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::*;
    use xcap::Monitor;

    fn monitors() -> Result<Vec<(Source, Monitor)>, String> {
        // xcap's Wayland portal fallback can grab the entire desktop before cropping.
        #[cfg(target_os = "linux")]
        if std::env::var_os("WAYLAND_DISPLAY").is_some()
            || std::env::var("XDG_SESSION_TYPE").is_ok_and(|s| s.eq_ignore_ascii_case("wayland"))
        {
            return Err("Scoped monitor capture requires X11 on Linux.".into());
        }
        let all = Monitor::all().map_err(|e| e.to_string())?;
        all.into_iter()
            .map(|m| {
                let id = m.id()?;
                let name = m.name()?;
                let label = match m.friendly_name() {
                    Ok(label) if label != name => format!("{label} ({name})"),
                    _ => name.clone(),
                };
                let source = Source::monitor(id, label.clone(), label);
                Ok((source, m))
            })
            .collect::<Result<Vec<_>, xcap::XCapError>>()
            .map_err(|e| e.to_string())
    }

    pub fn list() -> Result<Vec<Source>, String> {
        Ok(monitors()?.into_iter().map(|(source, _)| source).collect())
    }

    pub fn capture(source: &Source) -> Result<RgbaImage, String> {
        let (_, monitor) = monitors()?
            .into_iter()
            .find(|(s, _)| s.matches(source))
            .ok_or(GONE)?;
        monitor.capture_image().map_err(|e| e.to_string())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use block2::RcBlock;
    use objc2::{
        AnyThread, available,
        rc::{Retained, autoreleasepool},
    };
    use objc2_core_graphics::{
        CGBitmapContextCreate, CGColorSpace, CGContext, CGDisplayModelNumber,
        CGDisplaySerialNumber, CGDisplayVendorNumber, CGImage, CGImageAlphaInfo,
        CGPreflightScreenCaptureAccess,
    };
    use objc2_foundation::{NSArray, NSError};
    use objc2_screen_capture_kit::{
        SCContentFilter, SCDisplay, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
        SCWindow,
    };
    use std::{sync::mpsc, time::Duration};

    const TIMEOUT: Duration = Duration::from_secs(5);
    const DENIED: &str = "Allow Screen Recording for the launching app in System Settings > Privacy & Security, then restart it.";

    fn content() -> Result<Retained<SCShareableContent>, String> {
        if !available!(macos = 14.0) {
            return Err("Sharing requires macOS 14 or later.".into());
        }
        if !CGPreflightScreenCaptureAccess() {
            return Err(DENIED.into());
        }
        let (tx, rx) = mpsc::channel();
        let done = RcBlock::new(move |value: *mut SCShareableContent, error: *mut NSError| {
            // Retain the immutable snapshot beyond the callback.
            let _ = tx.send(if error.is_null() {
                unsafe { Retained::retain(value) }
            } else {
                None
            });
        });
        unsafe {
            SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
                true, true, &done,
            );
        }
        rx.recv_timeout(TIMEOUT)
            .map_err(|_| "Timed out listing shareable sources")?
            .ok_or_else(|| "Cannot list shareable sources.".into())
    }

    fn display(d: &SCDisplay) -> Source {
        let id = unsafe { d.displayID() };
        let label = unsafe { format!("Display {id} ({} × {})", d.width(), d.height()) };
        let owner = format!(
            "{}:{}:{}",
            CGDisplayVendorNumber(id),
            CGDisplayModelNumber(id),
            CGDisplaySerialNumber(id)
        );
        Source::monitor(id, label, owner)
    }

    fn window(w: &SCWindow) -> Option<Source> {
        unsafe {
            if !w.isOnScreen() || w.windowLayer() != 0 {
                return None;
            }
            let app = w.owningApplication()?;
            Source::window(
                app.processID().try_into().ok()?,
                w.windowID(),
                &app.applicationName().to_string(),
                &app.bundleIdentifier().to_string(),
                &w.title()?.to_string(),
            )
        }
    }

    pub fn list() -> Result<Vec<Source>, String> {
        autoreleasepool(|_| {
            let snapshot = content()?;
            let mut sources: Vec<_> = unsafe { snapshot.displays() }
                .iter()
                .map(|d| display(&d))
                .collect();
            sources.extend(
                unsafe { snapshot.windows() }
                    .iter()
                    .filter_map(|w| window(&w)),
            );
            Ok(sources)
        })
    }

    fn filter(source: &Source) -> Result<Retained<SCContentFilter>, String> {
        let snapshot = content()?;
        unsafe {
            if source.target.is_some() {
                let selected = snapshot
                    .windows()
                    .iter()
                    .find(|w| window(w).is_some_and(|s| s.matches(source)))
                    .ok_or(GONE)?;
                Ok(SCContentFilter::initWithDesktopIndependentWindow(
                    SCContentFilter::alloc(),
                    &selected,
                ))
            } else {
                let selected = snapshot
                    .displays()
                    .iter()
                    .find(|d| display(d).matches(source))
                    .ok_or(GONE)?;
                Ok(SCContentFilter::initWithDisplay_excludingWindows(
                    SCContentFilter::alloc(),
                    &selected,
                    &NSArray::new(),
                ))
            }
        }
    }

    pub fn capture(source: &Source) -> Result<RgbaImage, String> {
        autoreleasepool(|_| {
            let filter = filter(source)?;
            let (tx, rx) = mpsc::channel();
            let done = RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
                // The image is borrowed for the duration of this callback.
                let frame = if error.is_null() {
                    unsafe { image.as_ref() }.and_then(rgba)
                } else {
                    None
                };
                let _ = tx.send(frame);
            });
            unsafe {
                let size = filter.contentRect().size;
                let scale = f64::from(filter.pointPixelScale()).min(f64::from(WIDTH) / size.width);
                let width = (size.width * scale).round() as usize;
                let height = (size.height * scale).round() as usize;
                if width == 0 || !(1..=8192).contains(&height) {
                    return Err(GONE.into());
                }
                let config = SCStreamConfiguration::new();
                config.setWidth(width);
                config.setHeight(height);
                config.setShowsCursor(false);
                config.setIgnoreShadowsSingleWindow(true);
                if available!(macos = 14.2) {
                    config.setIncludeChildWindows(false);
                }
                SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
                    &filter,
                    &config,
                    Some(&done),
                );
            }
            rx.recv_timeout(TIMEOUT)
                .map_err(|_| "Screen capture timed out")?
                .ok_or_else(|| GONE.into())
        })
    }

    fn rgba(image: &CGImage) -> Option<RgbaImage> {
        let w = CGImage::width(Some(image));
        let h = CGImage::height(Some(image));
        if !(1..=WIDTH as usize).contains(&w) || !(1..=8192).contains(&h) {
            return None;
        }
        let mut pixels = RgbaImage::new(w as u32, h as u32);
        let rgb = CGColorSpace::new_device_rgb()?;
        // Render to a known layout. The context drops before its backing bytes move.
        let context = unsafe {
            CGBitmapContextCreate(
                pixels.as_mut_ptr().cast(),
                w,
                h,
                8,
                w * 4,
                Some(&rgb),
                CGImageAlphaInfo::PremultipliedLast.0,
            )?
        };
        CGContext::draw_image(
            Some(&context),
            CGContext::clip_bounding_box(Some(&context)),
            Some(image),
        );
        drop(context);
        Some(pixels)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_identity_survives_renaming_but_never_retargets() {
        let window =
            |pid, id, app, title| Source::window(pid, id, app, "org.example", title).unwrap();
        let selected = window(1, 4, "Editor", "A");
        assert!(selected.matches(&window(1, 4, "Editor", "B")));
        assert!(!selected.matches(&window(2, 4, "Editor", "A")));
        assert!(!selected.matches(&window(1, 5, "Editor", "A")));
        assert!(!selected.matches(&window(1, 4, "Other", "A")));
        assert!(!selected.matches(&Source::monitor(4, "A".into(), "Editor".into())));
    }

    #[test]
    fn monitor_identity_includes_device_and_display_id() {
        let monitor = |id, device: &str| Source::monitor(id, "Display".into(), device.into());
        let selected = monitor(7, "Panel A");
        assert!(selected.matches(&monitor(7, "Panel A")));
        assert!(!selected.matches(&monitor(8, "Panel A")));
        assert!(!selected.matches(&monitor(7, "Panel B")));
    }

    #[test]
    fn ableton_requires_a_window_owned_by_live() {
        assert!(
            Source::window(1, 4, "Live", "com.ableton.live", "Untitled")
                .unwrap()
                .is_ableton()
        );
        assert!(
            !Source::window(1, 4, "Live", "fake.app", "Ableton Live")
                .unwrap()
                .is_ableton()
        );
        assert!(!Source::monitor(4, "Live".into(), "com.ableton.live/Live".into()).is_ableton());
    }

    #[test]
    fn skip_sharing_ui_and_untitled_windows() {
        assert!(Source::window(std::process::id(), 3, "App", "", "Preview").is_none());
        assert!(Source::window(1, 3, "OpenCode", "", "Chat").is_none());
        assert!(Source::window(1, 3, "App", "ai.opencode.desktop", "Chat").is_none());
        assert!(Source::window(1, 3, "App", "", "ScreenLive picker").is_none());
        assert!(Source::window(1, 3, "App", "", " ").is_none());
    }

    #[test]
    fn bounds_jpeg_without_upscaling() {
        for (width, height, expected) in [(3072, 16, (1536, 8)), (80, 50, (80, 50))] {
            let bytes = jpeg(RgbaImage::new(width, height)).unwrap();
            let frame =
                image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg).unwrap();
            assert_eq!((frame.width(), frame.height()), expected);
        }
    }
}
