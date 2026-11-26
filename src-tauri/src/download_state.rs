use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::sync::{Notify, Semaphore};

pub(super) static WORKERS: Semaphore = Semaphore::const_new(2);
static JOBS: OnceLock<Mutex<HashMap<String, Arc<Notify>>>> = OnceLock::new();

pub(super) struct DownloadJob {
    id: String,
    pub cancel: Arc<Notify>,
}

impl DownloadJob {
    pub fn register(id: String) -> Result<Self, String> {
        let mut jobs = JOBS.get_or_init(Default::default).lock().map_err(|error| error.to_string())?;
        if jobs.contains_key(&id) {
            return Err("That download is already running.".into());
        }
        let cancel = Arc::new(Notify::new());
        jobs.insert(id.clone(), cancel.clone());
        Ok(Self { id, cancel })
    }
}

impl Drop for DownloadJob {
    fn drop(&mut self) {
        if let Ok(mut jobs) = JOBS.get_or_init(Default::default).lock() {
            jobs.remove(&self.id);
        }
    }
}

#[tauri::command]
pub(super) fn cancel_download(job_id: String) {
    if let Ok(jobs) = JOBS.get_or_init(Default::default).lock() {
        if let Some(cancel) = jobs.get(&job_id) {
            cancel.notify_one();
        }
    }
}

#[derive(Default)]
pub(super) struct DownloadProgress(pub(super) Option<Channel<DownloadEvent>>);

#[derive(Clone, serde::Serialize)]
#[serde(tag = "kind", content = "message", rename_all = "snake_case")]
pub(super) enum DownloadEvent {
    Stage(String),
    RetryWait(String),
}

impl DownloadProgress {
    pub fn stage(&self, label: &str) {
        if let Some(channel) = &self.0 {
            let _ = channel.send(DownloadEvent::Stage(label.to_owned()));
        }
    }

    fn retry_wait(&self, label: String) {
        if let Some(channel) = &self.0 {
            let _ = channel.send(DownloadEvent::RetryWait(label));
        }
    }
}

#[derive(Debug)]
pub(super) struct DownloadFailure {
    pub message: String,
    pub retryable: bool,
}

impl From<String> for DownloadFailure {
    fn from(message: String) -> Self { Self { message, retryable: false } }
}

impl From<&str> for DownloadFailure {
    fn from(message: &str) -> Self { message.to_owned().into() }
}

pub(super) fn temporary_connection_failure(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    if ["http error 401", "http error 403", "http error 404", "http error 429",
        "status code 401", "status code 403", "status code 404", "status code 429",
        "forbidden", "provider denied", "provider access restricted", "authentication",
        "requires login", "sign in", "certificate verify",
        "rate limit", "drm protected", "audio conversion failed", "postprocessing:"]
        .iter().any(|needle| message.contains(needle)) {
        return false;
    }
    ["timed out", "timeout", "http error 5", "status code 5", "connection reset",
        "connection refused", "connection aborted", "network is unreachable",
        "temporary failure", "failed to resolve", "name resolution", "remote disconnected",
        "network or provider connection failed"]
        .iter().any(|needle| message.contains(needle))
}

pub(super) async fn retry_download<T, F, Fut>(
    cancel: &Notify,
    progress: &DownloadProgress,
    initial_delay: Duration,
    mut attempt: F,
) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, DownloadFailure>>,
{
    let mut retries = 0;
    loop {
        match attempt().await {
            Ok(result) => return Ok(result),
            Err(error) if error.retryable && retries < 3 => {
                progress.stage(&format!("Attempt {} failed: {}", retries + 1, error.message));
                let delay = initial_delay * (1 << retries);
                retries += 1;
                progress.retry_wait(format!("Retry {retries} of 3 in {} seconds", delay.as_secs_f32()));
                tokio::select! {
                    biased;
                    _ = cancel.notified() => return Err("Download canceled.".into()),
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            Err(error) => return Err(error.message),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn cancellation_is_retained_until_the_worker_observes_it() {
        let id = "cancellation-test".to_string();
        let job = DownloadJob::register(id.clone()).unwrap();
        assert!(DownloadJob::register(id.clone()).is_err());
        cancel_download(id.clone());
        tokio::time::timeout(std::time::Duration::from_millis(100), job.cancel.notified()).await.unwrap();
        drop(job);
        assert!(DownloadJob::register(id).is_ok());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn retries_only_recoverable_failures_up_to_four_attempts() {
        for (success_on, retryable, expected) in [(2, true, 2), (3, true, 3), (5, true, 4), (5, false, 1)] {
            let mut calls = 0;
            let result = retry_download(&Notify::new(), &DownloadProgress::default(), Duration::ZERO, || {
                calls += 1;
                std::future::ready(if calls == success_on { Ok(()) }
                    else { Err(DownloadFailure { message: "fixture failure".into(), retryable }) })
            }).await;
            assert_eq!(calls, expected);
            assert_eq!(result.is_ok(), success_on == expected);
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancellation_interrupts_backoff_before_another_attempt() {
        let cancel = Notify::new();
        let mut calls = 0;
        let progress = DownloadProgress::default();
        let download = retry_download(&cancel, &progress, Duration::from_secs(60), || {
            calls += 1;
            std::future::ready(Err::<(), _>(DownloadFailure { message: "timeout".into(), retryable: true }))
        });
        let (result, ()) = tokio::join!(download, async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            cancel.notify_one();
        });
        assert_eq!(calls, 1);
        assert_eq!(result.unwrap_err(), "Download canceled.");
    }

    #[test]
    fn only_temporary_transport_failures_are_recoverable() {
        for error in ["Download timed out (YouTube)", "Connection reset by peer", "HTTP Error 503"] {
            assert!(temporary_connection_failure(error), "{error}");
        }
        for error in ["HTTP Error 403: timed out", "HTTP Error 429", "certificate verify failed",
            "Audio conversion failed: timeout", "Downloaded audio failed validation"] {
            assert!(!temporary_connection_failure(error), "{error}");
        }
    }
}
