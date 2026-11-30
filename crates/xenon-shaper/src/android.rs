//! JNI for `dev.xenon.agent.shaping.NativeShaper`. `run` blocks on the agent's own thread, so
//! that thread's `JNIEnv` stays valid for the `VpnService.protect(int)` callbacks the loop makes;
//! every other call only touches the shared [`Control`].

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use jni_sys::{jboolean, jint, jlong, jobject, jstring, jvalue, JNIEnv, JNI_FALSE, JNI_TRUE};

use crate::engine::{self, Config, Control};
use crate::limits::Limits;
use crate::net::Protected;
use crate::shape::Shape;

static CURRENT: Mutex<Option<Arc<Control>>> = Mutex::new(None);
/// A stop that arrived before `run` registered its loop; `reset` clears it.
static STOP_EARLY: AtomicBool = AtomicBool::new(false);

fn current() -> Option<Arc<Control>> {
    CURRENT.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

unsafe fn string_of(env: *mut JNIEnv, s: jstring) -> Option<String> {
    if s.is_null() {
        return None;
    }
    let f = **env;
    let chars = (f.GetStringUTFChars?)(env, s, std::ptr::null_mut());
    if chars.is_null() {
        return None;
    }
    let out = std::ffi::CStr::from_ptr(chars)
        .to_string_lossy()
        .into_owned();
    (f.ReleaseStringUTFChars?)(env, s, chars);
    Some(out)
}

unsafe fn new_string(env: *mut JNIEnv, s: &str) -> jstring {
    let c = std::ffi::CString::new(s.replace('\0', "")).unwrap_or_default();
    ((**env).NewStringUTF.expect("NewStringUTF"))(env, c.as_ptr())
}

/// `VpnService.protect(int)` on the calling thread's env.
unsafe fn protect(env: *mut JNIEnv, vpn: jobject, fd: i32) -> bool {
    let f = **env;
    let (Some(get_class), Some(get_method), Some(call), Some(check), Some(clear), Some(del)) = (
        f.GetObjectClass,
        f.GetMethodID,
        f.CallBooleanMethodA,
        f.ExceptionCheck,
        f.ExceptionClear,
        f.DeleteLocalRef,
    ) else {
        return false;
    };
    let cls = get_class(env, vpn);
    let mid = get_method(env, cls, c"protect".as_ptr(), c"(I)Z".as_ptr());
    del(env, cls);
    if mid.is_null() {
        clear(env);
        return false;
    }
    let args = [jvalue { i: fd }];
    let ok = call(env, vpn, mid, args.as_ptr());
    if check(env) != JNI_FALSE {
        clear(env);
        return false;
    }
    ok != JNI_FALSE
}

/// `NativeShaper.run(vpn, fd, shapeJson)`: owns `fd` (detached by the caller) and blocks until
/// `stop()`. Returns the final counters, or `error=<why>`.
///
/// # Safety
/// Called by the JVM with a valid env on the calling thread.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_agent_shaping_NativeShaper_run(
    env: *mut JNIEnv,
    _cls: jobject,
    vpn: jobject,
    fd: jint,
    shape: jstring,
) -> jstring {
    let Some(shape) = string_of(env, shape).as_deref().and_then(Shape::from_json) else {
        libc::close(fd);
        return new_string(env, "error=bad_shape");
    };
    let control = match Control::new() {
        Ok(c) => Arc::new(c),
        Err(_) => {
            libc::close(fd);
            return new_string(env, "error=no_pipe");
        }
    };
    *CURRENT.lock().unwrap_or_else(|e| e.into_inner()) = Some(control.clone());
    if STOP_EARLY.load(Ordering::SeqCst) {
        control.stop();
    }
    let seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(1);
    let config = Config {
        shape,
        limits: Limits::of_process(),
        seed,
    };
    let mut upstream = Protected::new(|sock| protect(env, vpn, sock));
    let out = match engine::run(fd, config, &mut upstream, &control) {
        Ok(s) => s,
        Err(e) => format!("error=io_{}", e.raw_os_error().unwrap_or(0)),
    };
    // Only our own: a newer loop may have registered meanwhile (a stop raced a new start).
    let mut current = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
    if current.as_ref().is_some_and(|c| Arc::ptr_eq(c, &control)) {
        *current = None;
    }
    drop(current);
    new_string(env, &out)
}

/// Clears an earlier stop; call before starting `run`'s thread.
///
/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_agent_shaping_NativeShaper_reset(
    _env: *mut JNIEnv,
    _cls: jobject,
) -> jboolean {
    STOP_EARLY.store(false, Ordering::SeqCst);
    JNI_TRUE
}

/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_agent_shaping_NativeShaper_stop(
    _env: *mut JNIEnv,
    _cls: jobject,
) -> jboolean {
    STOP_EARLY.store(true, Ordering::SeqCst);
    if let Some(c) = current() {
        c.stop();
    }
    JNI_TRUE
}

/// # Safety
/// Called by the JVM with a valid env.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_agent_shaping_NativeShaper_setShape(
    env: *mut JNIEnv,
    _cls: jobject,
    shape: jstring,
) -> jboolean {
    match (
        string_of(env, shape).as_deref().and_then(Shape::from_json),
        current(),
    ) {
        (Some(s), Some(c)) => {
            c.set_shape(s);
            JNI_TRUE
        }
        _ => JNI_FALSE,
    }
}

/// # Safety
/// Called by the JVM with a valid env.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_agent_shaping_NativeShaper_stats(
    env: *mut JNIEnv,
    _cls: jobject,
) -> jstring {
    new_string(env, &current().map(|c| c.stats()).unwrap_or_default())
}

/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_agent_shaping_NativeShaper_expectProbe(
    _env: *mut JNIEnv,
    _cls: jobject,
    nonce: jlong,
) -> jboolean {
    match current() {
        Some(c) => {
            c.expect_probe(nonce as u64);
            JNI_TRUE
        }
        None => JNI_FALSE,
    }
}

/// Bit 0: the IPv4 probe was seen; bit 1: the IPv6 one.
///
/// # Safety
/// Called by the JVM.
#[no_mangle]
pub unsafe extern "C" fn Java_dev_xenon_agent_shaping_NativeShaper_probesSeen(
    _env: *mut JNIEnv,
    _cls: jobject,
) -> jint {
    current().map(|c| c.probes_seen() as jint).unwrap_or(0)
}
