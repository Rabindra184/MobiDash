//! Local speech-to-text through whisper.cpp's `whisper-cli` (ADR-0016: local first).
//!
//! Environment:
//!   XENON_WHISPER_MODEL  path to a ggml model, e.g. ggml-base.en.bin (required for transcripts)
//!   XENON_WHISPER_CLI    whisper.cpp CLI binary, default "whisper-cli"

use super::{analysis, wav};
use anyhow::{bail, Context, Result};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;

const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(120);

pub struct Whisper {
    cli: String,
    model: PathBuf,
}

impl Whisper {
    /// The configured transcriber, or why there is none (reported as `unsupported`).
    pub fn from_env() -> std::result::Result<Whisper, String> {
        let model = std::env::var("XENON_WHISPER_MODEL")
            .ok()
            .filter(|m| !m.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| {
                "no speech-to-text: set XENON_WHISPER_MODEL to a whisper.cpp ggml model".to_string()
            })?;
        if !model.is_file() {
            return Err(format!(
                "no speech-to-text: XENON_WHISPER_MODEL {} is not a file",
                model.display()
            ));
        }
        let cli = std::env::var("XENON_WHISPER_CLI")
            .ok()
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| "whisper-cli".into());
        let found = std::process::Command::new(&cli)
            .arg("--help")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok();
        if !found {
            return Err(format!(
                "no speech-to-text: {cli} not found (install whisper.cpp or set XENON_WHISPER_CLI)"
            ));
        }
        Ok(Whisper { cli, model })
    }

    /// English transcript of mono 48 kHz samples.
    pub async fn transcribe(&self, mono_48k: &[f32]) -> Result<String> {
        let dir = std::env::temp_dir().join(format!(
            "xenon-whisper-{}-{}",
            std::process::id(),
            chrono::Local::now().format("%H%M%S%f")
        ));
        std::fs::create_dir_all(&dir)?;
        let file = dir.join("speech.wav");
        let pcm: Vec<i16> = analysis::to_16k(mono_48k)
            .iter()
            .map(|&v| (v * 32767.0).clamp(-32768.0, 32767.0) as i16)
            .collect();
        wav::write(&file, 16_000, 1, &pcm)?;
        let output = timeout(
            TRANSCRIBE_TIMEOUT,
            Command::new(&self.cli)
                .arg("-m")
                .arg(&self.model)
                .arg("-f")
                .arg(&file)
                .args(["-nt", "-l", "en", "-np"])
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .context("whisper-cli timed out");
        let _ = std::fs::remove_dir_all(&dir);
        let output = output?.context("running whisper-cli")?;
        if !output.status.success() {
            bail!(
                "whisper-cli failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    }
}
