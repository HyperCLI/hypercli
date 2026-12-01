use super::{failed, Result};
use std::{
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    ptr::null,
};
use tokio::process::Child;
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE},
    System::{Diagnostics::ToolHelp::*, JobObjects::*, Threading::*},
};

/// Never submit a batch shim to CreateProcess. Resolve only literal .exe files;
/// a bare executable uses the publisher's PATH and an explicit path uses cwd.
pub(super) fn executable(name: &str, cwd: &Path) -> Result<PathBuf> {
    let mut file = PathBuf::from(name);
    match file.extension().and_then(|ext| ext.to_str()) {
        None => {
            file.set_extension("exe");
        }
        Some(ext) if ext.eq_ignore_ascii_case("exe") => {}
        _ => return Err(failed("expected a Windows executable (.exe)")),
    }
    let dirs = if file.components().count() > 1 {
        vec![cwd.to_owned()]
    } else {
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .filter(|dir| !dir.as_os_str().is_empty())
            .map(|dir| cwd.join(dir))
            .collect()
    };
    for dir in dirs {
        let candidate = dir.join(&file);
        if candidate.is_file() {
            let resolved = candidate.canonicalize().map_err(failed)?;
            if resolved
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
            {
                return Ok(resolved);
            }
        }
    }
    Err(failed("Windows executable not found"))
}

fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // All callers pass a fresh handle from a Win32 creation/open function.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

/// The caller spawned suspended with kill_on_drop; no user code can run before
/// assignment. The unnamed, non-inheritable last job handle owns group cleanup.
pub(super) fn attach_and_resume(child: &Child) -> io::Result<OwnedHandle> {
    let pid = child
        .id()
        .ok_or_else(|| io::Error::other("missing child ID"))?;
    let process = child
        .raw_handle()
        .ok_or_else(|| io::Error::other("missing child handle"))?;
    unsafe {
        let job = owned(CreateJobObjectW(null(), null()))?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), process) == 0
        {
            return Err(io::Error::last_os_error());
        }
        // Tokio exposes the process handle but not the primary thread handle.
        // Before its first resume the new process has only its initial thread.
        let snapshot = owned(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0))?;
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut found = Thread32First(snapshot.as_raw_handle(), &mut entry);
        while found != 0 {
            if entry.th32OwnerProcessID == pid {
                let thread = owned(OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID))?;
                if ResumeThread(thread.as_raw_handle()) == u32::MAX {
                    return Err(io::Error::last_os_error());
                }
                return Ok(job);
            }
            found = Thread32Next(snapshot.as_raw_handle(), &mut entry);
        }
        Err(io::Error::other("suspended primary thread not found"))
    }
}
