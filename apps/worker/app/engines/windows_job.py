"""Per-command Win32 job ownership, independent of the wrapper's lifetime."""

import ctypes as ct
import threading
import time
from ctypes.wintypes import BOOL, DWORD, HANDLE, LPCWSTR
from subprocess import Popen

import psutil

CREATE_SUSPENDED = 0x00000004
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JobObjectExtendedLimitInformation = 9
JobObjectBasicAccountingInformation = 1


class _Accounting(ct.Structure):
    _fields_ = [
        ("Times", ct.c_int64 * 4),
        ("TotalPageFaultCount", DWORD),
        ("TotalProcesses", DWORD),
        ("ActiveProcesses", DWORD),
        ("TotalTerminatedProcesses", DWORD),
    ]


class _BasicLimits(ct.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ct.c_int64),
        ("PerJobUserTimeLimit", ct.c_int64),
        ("LimitFlags", DWORD),
        ("MinimumWorkingSetSize", ct.c_size_t),
        ("MaximumWorkingSetSize", ct.c_size_t),
        ("ActiveProcessLimit", DWORD),
        ("Affinity", ct.c_size_t),
        ("PriorityClass", DWORD),
        ("SchedulingClass", DWORD),
    ]


class _ExtendedLimits(ct.Structure):
    _fields_ = [
        ("BasicLimitInformation", _BasicLimits),
        ("IoInfo", ct.c_uint64 * 6),
        ("ProcessMemoryLimit", ct.c_size_t),
        ("JobMemoryLimit", ct.c_size_t),
        ("PeakProcessMemoryUsed", ct.c_size_t),
        ("PeakJobMemoryUsed", ct.c_size_t),
    ]


_kernel = ct.WinDLL("kernel32", use_last_error=True)
_kernel.CreateJobObjectW.argtypes = (ct.c_void_p, LPCWSTR)
_kernel.CreateJobObjectW.restype = HANDLE
_kernel.SetInformationJobObject.argtypes = (HANDLE, ct.c_int, ct.POINTER(_ExtendedLimits), DWORD)
_kernel.SetInformationJobObject.restype = BOOL
_kernel.AssignProcessToJobObject.argtypes = (HANDLE, HANDLE)
_kernel.AssignProcessToJobObject.restype = BOOL
_kernel.TerminateJobObject.argtypes = (HANDLE, ct.c_uint)
_kernel.TerminateJobObject.restype = BOOL
_kernel.QueryInformationJobObject.argtypes = (HANDLE, ct.c_int, ct.POINTER(_Accounting), DWORD, ct.c_void_p)
_kernel.QueryInformationJobObject.restype = BOOL
_kernel.CloseHandle.argtypes = (HANDLE,)
_kernel.CloseHandle.restype = BOOL


class WindowsJob:
    def __init__(self, proc: Popen) -> None:
        self._lock = threading.Lock()
        self._handle = _kernel.CreateJobObjectW(None, None)
        if not self._handle:
            raise ct.WinError(ct.get_last_error())
        try:
            limits = _ExtendedLimits()
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if not _kernel.SetInformationJobObject(
                self._handle, JobObjectExtendedLimitInformation, ct.byref(limits), ct.sizeof(limits)
            ):
                raise ct.WinError(ct.get_last_error())
            # Popen owns the process handle and has closed the primary thread
            # handle. Resume all threads only once descendants will inherit the job.
            if not _kernel.AssignProcessToJobObject(self._handle, int(proc._handle)):
                raise ct.WinError(ct.get_last_error())
            psutil.Process(proc.pid).resume()
        except BaseException:
            self.close()
            raise

    def terminate(self) -> None:
        self.close(terminate=True)

    def close(self, *, terminate: bool = False) -> None:
        # Timeout, cancellation and the reader's finally can race. Never use
        # a closed handle, even if Windows reuses its value for the next job.
        with self._lock:
            if self._handle:
                try:
                    if terminate and _kernel.TerminateJobObject(self._handle, 1):
                        # Termination is asynchronous. Give descendants a bounded
                        # window to exit before reporting cancellation to callers.
                        info = _Accounting()
                        deadline = time.monotonic() + 2
                        while time.monotonic() < deadline and _kernel.QueryInformationJobObject(
                            self._handle, JobObjectBasicAccountingInformation, ct.byref(info), ct.sizeof(info), None
                        ) and info.ActiveProcesses:
                            time.sleep(0.01)
                finally:
                    _kernel.CloseHandle(self._handle)
                    self._handle = None
