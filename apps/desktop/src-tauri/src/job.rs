//! Bind the venv launcher and its Python descendants to a private job at
//! creation. Command::spawn followed by AssignProcessToJobObject leaves a race
//! if the launcher starts another interpreter or the desktop crashes first.
use std::{
    fs::File,
    io,
    mem::{size_of, size_of_val, zeroed},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{JobObjects::*, Threading::*},
};

pub struct ManagedWorker {
    job: Option<OwnedHandle>,
    process: OwnedHandle,
}

fn check(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn kill_on_close_job() -> io::Result<OwnedHandle> {
    // SAFETY: unnamed, non-inheritable handle, exclusively owned on success.
    unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check(SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ))?;
        Ok(job)
    }
}

struct Attributes(LPPROC_THREAD_ATTRIBUTE_LIST);

impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: the backing buffer and the attribute values outlive this guard.
        unsafe { DeleteProcThreadAttributeList(self.0) }
    }
}

impl ManagedWorker {
    pub fn spawn(python: &Path, worker: &Path, log: File) -> io::Result<Self> {
        let job = kill_on_close_job()?;
        let stdin = File::open("NUL")?;
        let jobs = [job.as_raw_handle()];
        let streams = [stdin.as_raw_handle(), log.as_raw_handle()];
        let exe: Vec<_> = python.as_os_str().encode_wide().chain([0]).collect();
        let cwd: Vec<_> = worker.as_os_str().encode_wide().chain([0]).collect();
        let mut command: Vec<u16> = ['"' as u16]
            .into_iter()
            .chain(python.as_os_str().encode_wide())
            .chain("\" run.py\0".encode_utf16())
            .collect();

        // SAFETY: CreateProcessW receives terminated UTF-16 buffers and an
        // aligned attribute list. All handles and buffers live through the call.
        unsafe {
            for handle in streams {
                check(SetHandleInformation(
                    handle,
                    HANDLE_FLAG_INHERIT,
                    HANDLE_FLAG_INHERIT,
                ))?;
            }
            let mut bytes = 0;
            InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
            if bytes == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
            let ptr = storage.as_mut_ptr().cast();
            check(InitializeProcThreadAttributeList(ptr, 2, 0, &mut bytes))?;
            let attrs = Attributes(ptr);
            for (key, handles) in [
                (PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs.as_slice()),
                (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, streams.as_slice()),
            ] {
                check(UpdateProcThreadAttribute(
                    attrs.0,
                    0,
                    key as usize,
                    handles.as_ptr().cast(),
                    size_of_val(handles),
                    null_mut(),
                    null(),
                ))?;
            }

            let mut info: STARTUPINFOEXW = zeroed();
            info.StartupInfo.cb = size_of_val(&info) as u32;
            info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            info.StartupInfo.hStdInput = streams[0];
            info.StartupInfo.hStdOutput = streams[1];
            info.StartupInfo.hStdError = streams[1];
            info.lpAttributeList = attrs.0;
            let mut child: PROCESS_INFORMATION = zeroed();
            check(CreateProcessW(
                exe.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                null(),
                cwd.as_ptr(),
                &info.StartupInfo,
                &mut child,
            ))?;
            drop(OwnedHandle::from_raw_handle(child.hThread));
            Ok(Self {
                job: Some(job),
                process: OwnedHandle::from_raw_handle(child.hProcess),
            })
        }
    }

    pub fn try_wait(&self) -> io::Result<Option<u32>> {
        // SAFETY: self owns the process handle for the entire wait.
        unsafe {
            let handle = self.process.as_raw_handle();
            match WaitForSingleObject(handle, 0) {
                WAIT_TIMEOUT => Ok(None),
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    check(GetExitCodeProcess(handle, &mut code))?;
                    Ok(Some(code))
                }
                _ => Err(io::Error::last_os_error()),
            }
        }
    }
}

impl Drop for ManagedWorker {
    fn drop(&mut self) {
        drop(self.job.take());
        // SAFETY: closing the job terminates the tree. Keep the process handle
        // alive for a bounded wait so immediate relaunch can rebind the port.
        unsafe {
            WaitForSingleObject(self.process.as_raw_handle(), 2000);
        }
    }
}
