use std::process::{Output, Stdio};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;

#[cfg(windows)]
pub(super) fn download_job(
    child: &tokio::process::Child,
) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    // The owning handle closes the job and stops remaining FFmpeg/Deno descendants.
    let handle = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(job) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let process = child
        .raw_handle()
        .ok_or_else(|| std::io::Error::other("Media child handle unavailable."))?;
    if unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
    } == 0
        || unsafe { AssignProcessToJobObject(job, process) } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(handle)
}

pub(super) async fn run_download_tool(
    command: &mut Command,
    tool: &str,
    seconds: u64,
) -> Result<Output, String> {
    run_download_tool_with_progress(command, tool, seconds, |_| {}).await
}

pub(super) async fn run_download_tool_with_progress(
    command: &mut Command,
    tool: &str,
    seconds: u64,
    mut on_stdout: impl FnMut(&[u8]) + Send,
) -> Result<Output, String> {
    let mut child = command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("NO_COLOR", "1")
        .spawn()
        .map_err(|error| format!("Could not launch {tool} with the media runtime.\n{error}"))?;
    #[cfg(windows)]
    let job = match download_job(&child) {
        Ok(job) => Some(job),
        Err(_) if child.try_wait().ok().flatten().is_some() => None,
        Err(error) => {
            let _ = child.kill().await;
            return Err(format!("Could not isolate the {tool} process.\n{error}"));
        }
    };
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout is piped"));
    let mut stderr = child.stderr.take().expect("stderr is piped");
    let mut out = Vec::new();
    let mut err = Vec::new();
    let read_stdout = async {
        let mut line = Vec::new();
        while stdout.read_until(b'\n', &mut line).await? > 0 {
            on_stdout(&line);
            out.extend_from_slice(&line);
            line.clear();
        }
        Ok::<_, std::io::Error>(())
    };
    match tokio::time::timeout(Duration::from_secs(seconds), async {
        tokio::try_join!(
            child.wait(),
            read_stdout,
            stderr.read_to_end(&mut err)
        )
    })
    .await
    {
        Ok(Ok((status, _, _))) => Ok(Output {
            status,
            stdout: out,
            stderr: err,
        }),
        Ok(Err(error)) => Err(format!("Could not read output from {tool}.\n{error}")),
        Err(_) => {
            #[cfg(windows)]
            drop(job);
            let _ = child.kill().await;
            let detail = String::from_utf8_lossy(&err);
            let tail: String = detail
                .trim()
                .chars()
                .rev()
                .take(900)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            Err(format!(
                "Download timed out ({tool}, {seconds} seconds).\n{tail}"
            ))
        }
    }
}
