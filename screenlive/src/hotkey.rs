//! Register one shortcut on the main thread only while sharing. No keyboard monitor.
use std::{ffi::c_void, ptr::null_mut};

type Handle = *mut c_void;
#[repr(C)]
struct Pair(u32, u32);

#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn GetApplicationEventTarget() -> Handle;
    fn RegisterEventHotKey(
        code: u32,
        modifiers: u32,
        id: Pair,
        target: Handle,
        flags: u32,
        out: *mut Handle,
    ) -> i32;
    fn UnregisterEventHotKey(key: Handle) -> i32;
    fn ReceiveNextEvent(
        n: u32,
        types: *const Pair,
        timeout: f64,
        pull: u8,
        out: *mut Handle,
    ) -> i32;
    fn ReleaseEvent(event: Handle);
}

pub struct StopKey(Handle);
impl StopKey {
    pub fn register() -> Option<Self> {
        let mut key = null_mut();
        let id = Pair(u32::from_be_bytes(*b"SLiv"), 1);
        // Escape, Option + Control.
        let status = unsafe {
            RegisterEventHotKey(
                0x35,
                (1 << 11) | (1 << 12),
                id,
                GetApplicationEventTarget(),
                0,
                &mut key,
            )
        };
        if status == 0 && !key.is_null() {
            Some(Self(key))
        } else {
            None
        }
    }

    pub fn pressed(&self) -> bool {
        let pressed = Pair(u32::from_be_bytes(*b"keyb"), 5);
        let mut event = null_mut();
        unsafe {
            if ReceiveNextEvent(1, &pressed, 0.0, 1, &mut event) != 0 {
                return false;
            }
            ReleaseEvent(event);
        }
        true
    }
}
impl Drop for StopKey {
    fn drop(&mut self) {
        unsafe {
            UnregisterEventHotKey(self.0);
        }
    }
}
