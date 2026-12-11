//! Windows: the Ollama that Memory's containers use, asked from inside them.
//!
//! The api and the worker call `host.docker.internal:11434`. Docker Desktop
//! sends that to this computer's loopback, where this app looks for the
//! person's Ollama. Docker Engine installed inside WSL sends it to the WSL
//! distro instead: there the containers use whatever Ollama runs inside WSL,
//! and an Ollama on Windows is one they never reach. The app read the model
//! list from 127.0.0.1 all the same. It named a chat model the containers'
//! Ollama did not have, so every background job failed, and Settings > Model
//! downloaded into the Ollama Memory does not use.
//!
//! So on Windows the app asks through the api container, with curl to the
//! address the api itself calls: for the list of models before and after a
//! start, and for "Download recommended model". With Docker Desktop that is
//! the same Ollama as before, reached another way.
//!
//! Compiled everywhere, like container_reach, so its tests run on every leg of
//! `desktop-build.yml`.

#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use std::io::{BufReader, Read};
use std::process::{Child, Stdio};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::container_reach::{api_container, container_not_running};
use super::ollama_sidecar::{self, PullProgress, OLLAMA_PORT};

/// How long curl may take to list the models.
const LIST_MAX_SECONDS: u64 = 5;

/// How long the whole `docker exec` for the list may take: curl's limit plus
/// Docker's start-up.
const LIST_TIMEOUT: Duration = Duration::from_secs(20);

/// The subject of the log lines and messages about this Ollama.
pub const OLLAMA: &str = "The Ollama that Memory's containers reach";

/// Said after a message about this Ollama when it is not the one on this
/// computer's 127.0.0.1, so the person knows which one to fix.
pub const NOT_THIS_COMPUTERS: &str = "Memory uses the Ollama its containers reach, which is not the one on this \
     computer: with Docker Engine installed inside WSL, it is the Ollama running in WSL.";

/// Why the containers' Ollama could not be asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unanswered {
    /// The api container is not running, so there is nothing to ask through.
    NotRunning,
    /// What curl or Docker said.
    Failed(String),
}

fn url(path: &str) -> String {
    format!("http://host.docker.internal:{OLLAMA_PORT}{path}")
}

/// The `docker` arguments that list the models. No shell, so nothing is
/// quoted. `--noproxy` because the api calls Ollama directly, whatever proxy
/// the image sets. `--fail` keeps an error page out of stdout.
fn tags_args(container: &str) -> Vec<String> {
    let max_seconds = LIST_MAX_SECONDS.to_string();
    let url = url("/api/tags");
    ["exec", container, "curl", "--noproxy", "*", "-sS", "--fail", "-m", &max_seconds, &url]
        .iter()
        .map(|arg| arg.to_string())
        .collect()
}

/// The `docker` arguments of a download. `-N` hands each progress line on as
/// it comes. No `--fail` and no time limit: Ollama reports a failed pull in
/// the body, and a large model takes as long as it takes.
fn pull_args(container: &str, model: &str) -> Vec<String> {
    let body = serde_json::json!({ "model": model, "stream": true }).to_string();
    let url = url("/api/pull");
    [
        "exec",
        container,
        "curl",
        "--noproxy",
        "*",
        "-sS",
        "-N",
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json",
        "-d",
        &body,
        &url,
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect()
}

/// Reads the outcome of the list's `docker exec`. `exit_code` is None when the
/// process was ended by a signal. An exit above 128 is curl killed inside a
/// container that is going away, as in container_reach::classify.
fn read_list(exit_code: Option<i32>, stdout: &str, stderr: &str) -> Result<Vec<String>, Unanswered> {
    // Docker 29 writes a failed exec to stdout when stdout is a pipe.
    let said = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };

    match exit_code {
        Some(0) => ollama_sidecar::parse_tags(stdout).map_err(Unanswered::Failed),
        _ if container_not_running(said) => Err(Unanswered::NotRunning),
        Some(code) if code > 128 => Err(Unanswered::NotRunning),
        Some(code) if said.is_empty() => Err(Unanswered::Failed(format!("curl exited with code {code}"))),
        Some(_) => Err(Unanswered::Failed(said.to_string())),
        None => Err(Unanswered::Failed("`docker exec` was ended by a signal".to_string())),
    }
}

/// Starts `docker` with `args`, output piped and no stdin.
fn spawn(args: &[String]) -> Result<Child, String> {
    crate::stack_manager::docker_command()
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not run docker: {e}"))
}

/// Reads a pipe to its end on its own thread, so a child that writes more
/// than the pipe holds is never stuck waiting for this one.
fn drain(pipe: Option<impl Read + Send + 'static>) -> Option<JoinHandle<String>> {
    pipe.map(|mut pipe| {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = pipe.read_to_string(&mut text);
            text
        })
    })
}

fn joined(handle: Option<JoinHandle<String>>) -> String {
    handle.and_then(|handle| handle.join().ok()).unwrap_or_default()
}

/// The local models the containers' Ollama serves, in the order it lists them.
/// Blocking: one `docker exec`, up to LIST_TIMEOUT.
pub fn served_models() -> Result<Vec<String>, Unanswered> {
    let mut child = spawn(&tags_args(&api_container())).map_err(Unanswered::Failed)?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());
    let deadline = Instant::now() + LIST_TIMEOUT;

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(Unanswered::Failed(format!(
                    "`docker exec` did not finish within {}s",
                    LIST_TIMEOUT.as_secs()
                )));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(Unanswered::Failed(format!("could not wait for docker: {e}"))),
        }
    };

    read_list(status.code(), &joined(stdout), &joined(stderr))
}

/// Has the containers' Ollama pull `model`, calling `on_progress` as
/// ollama_sidecar::pull_model_reporting does. Errors read like that
/// function's, so describe_pull_failure words them for the person.
pub fn pull_reporting(model: &str, on_progress: impl FnMut(PullProgress)) -> Result<(), String> {
    let mut child = spawn(&pull_args(&api_container(), model))
        .map_err(|e| format!("Failed to request pull of {model}: {e}"))?;
    let stderr = drain(child.stderr.take());
    let read = match child.stdout.take() {
        Some(stdout) => ollama_sidecar::read_pull_progress(model, BufReader::new(stdout), on_progress),
        None => Err(format!("Failed to read pull progress for {model}: no output")),
    };
    // A failed read has stopped listening, so the pull is not waited out.
    if read.is_err() {
        let _ = child.kill();
    }
    let status = child.wait();
    let said = joined(stderr);

    match read {
        Ok(()) => Ok(()),
        Err(e) if container_not_running(&said) => Err(format!("{e}. Memory's api container is not running.")),
        Err(e) if !said.trim().is_empty() && status.is_ok_and(|status| !status.success()) => {
            Err(format!("{e}: {}", said.trim()))
        }
        Err(e) => Err(e),
    }
}

/// Whether the containers' Ollama is another one than the Ollama on this
/// computer's 127.0.0.1, judged by what each serves. Two Ollamas with the same
/// models count as one: for choosing a model they are the same.
pub fn differs_from(on_this_computer: Option<&[String]>, containers: &[String]) -> bool {
    let sorted = |names: &[String]| {
        let mut names: Vec<String> = names
            .iter()
            .map(|name| name.strip_suffix(":latest").unwrap_or(name).to_string())
            .collect();
        names.sort();
        names
    };

    on_this_computer.is_none_or(|local| sorted(local) != sorted(containers))
}

/// The chat model `.env` should name, from what the containers' Ollama
/// serves: the recommended one when it has it, otherwise the first local chat
/// model it lists. None when it serves no chat model, where no name is better
/// than another.
pub fn model_to_ask_for(served: &[String]) -> Option<String> {
    if served
        .iter()
        .any(|name| ollama_sidecar::same_model(name, ollama_sidecar::DEFAULT_CHAT_MODEL))
    {
        return Some(ollama_sidecar::DEFAULT_CHAT_MODEL.to_string());
    }

    ollama_sidecar::choose_host_chat_model(served)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn the_list_and_the_download_go_to_the_address_the_api_calls() {
        assert_eq!(
            tags_args("ci-server-desktop-api-1"),
            [
                "exec",
                "ci-server-desktop-api-1",
                "curl",
                "--noproxy",
                "*",
                "-sS",
                "--fail",
                "-m",
                "5",
                "http://host.docker.internal:11434/api/tags",
            ]
        );

        let pull = pull_args("ci-server-desktop-api-1", "gemma4:e4b");
        assert_eq!(pull[..3], ["exec", "ci-server-desktop-api-1", "curl"]);
        assert_eq!(pull.last().map(String::as_str), Some("http://host.docker.internal:11434/api/pull"));
        let body = &pull[pull.iter().position(|arg| arg == "-d").unwrap() + 1];
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            serde_json::json!({ "model": "gemma4:e4b", "stream": true })
        );
        assert!(!pull.contains(&"--fail".to_string()), "a failed pull is reported in the body");
        assert!(!pull.contains(&"-m".to_string()), "a large model takes as long as it takes");
    }

    #[test]
    fn the_list_reads_the_local_models_and_tells_a_stopped_api_from_a_failure() {
        let tags = r#"{"models":[{"name":"nemotron-3-nano:4b"},{"name":"gpt-oss:120b-cloud"},{"name":"nomic-embed-text:latest"}]}"#;
        assert_eq!(
            read_list(Some(0), tags, ""),
            Ok(names(&["nemotron-3-nano:4b", "nomic-embed-text:latest"]))
        );

        assert_eq!(
            read_list(Some(1), "", "Error response from daemon: No such container: ci-server-desktop-api-1"),
            Err(Unanswered::NotRunning)
        );
        assert_eq!(
            read_list(Some(1), "", "Error response from daemon: Container 399e is restarting, wait until the container is running"),
            Err(Unanswered::NotRunning)
        );
        assert_eq!(read_list(Some(137), "", ""), Err(Unanswered::NotRunning));
        assert_eq!(
            read_list(Some(7), "", "curl: (7) Failed to connect to host.docker.internal port 11434"),
            Err(Unanswered::Failed(
                "curl: (7) Failed to connect to host.docker.internal port 11434".to_string()
            ))
        );
        assert_eq!(
            read_list(Some(22), "", ""),
            Err(Unanswered::Failed("curl exited with code 22".to_string()))
        );
        assert!(matches!(read_list(Some(0), "<html>", ""), Err(Unanswered::Failed(_))));
    }

    /// The case this module exists for: Ollama on Windows has the recommended
    /// model, the one inside WSL that the containers reach does not.
    #[test]
    fn the_model_comes_from_the_containers_ollama_not_from_this_computers() {
        let on_windows = names(&["gemma4:e4b", "qwen2.5vl:7b", "qwen3:8b"]);
        let in_wsl = names(&["nemotron-3-nano:4b", "gemma3:latest", "nomic-embed-text:latest", "llama3:latest"]);

        assert!(differs_from(Some(on_windows.as_slice()), &in_wsl));
        assert_eq!(model_to_ask_for(&in_wsl).as_deref(), Some("nemotron-3-nano:4b"));
        assert_eq!(model_to_ask_for(&on_windows).as_deref(), Some("gemma4:e4b"));
        assert_eq!(model_to_ask_for(&names(&["nomic-embed-text:latest"])), None);
    }

    #[test]
    fn docker_desktop_reaches_the_same_ollama_by_another_way() {
        let listed = names(&["gemma4:e4b", "nomic-embed-text:latest"]);
        let same = names(&["nomic-embed-text", "gemma4:e4b"]);

        assert!(!differs_from(Some(listed.as_slice()), &same));
        assert!(differs_from(None, &same), "nothing answers on this computer");
    }
}
