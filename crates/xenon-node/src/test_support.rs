//! Helpers shared by the crate's unit tests.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

/// The first argument with which a script written by [`write_script`] exits at once.
const WARM: &str = "__xenon_warm__";

/// Write a fake tool (an `adb`, `ideviceinstaller`, ...): a `#!/bin/sh` script at `path`, made
/// executable and run once before it is returned.
///
/// - Written by a separate `cp`, never through a handle this process holds: on Linux a test
///   thread forking while the script is open for writing hands that handle to its child, and
///   running the script then fails with ETXTBSY ("Text file busy", rust-lang/rust#114554).
/// - Run once first because macOS checks a newly written executable at its first exec. On a
///   loaded machine that took 3 to 4.5 s (later execs of the same file: milliseconds), which
///   the Node's own limits on the tools (5 s for `logcat -c`) and the tests' waits then pay
///   for. The warm-up run exits before the script's own first line, so it records nothing.
pub fn write_script(path: &Path, script: &str) {
    let body = script
        .strip_prefix("#!/bin/sh\n")
        .expect("a fake tool is a #!/bin/sh script");
    let name = path.file_name().unwrap().to_string_lossy();
    let draft = path.with_file_name(format!(".{name}.draft"));
    std::fs::write(
        &draft,
        format!("#!/bin/sh\n[ \"$1\" = {WARM} ] && exit 0\n{body}"),
    )
    .unwrap();
    let copied = std::process::Command::new("cp")
        .arg(&draft)
        .arg(path)
        .status()
        .unwrap();
    assert!(copied.success(), "copying {} failed", path.display());
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    let warm = std::process::Command::new(path).arg(WARM).status().unwrap();
    assert!(warm.success(), "{} did not run", path.display());
}
