//! Minimal Linux UAPI. All descriptors opened here are close-on-exec. Grants
//! use the pinned object, including when a caller has already checked a path.
use crate::refuse;
use std::ffi::{CString, OsStr, OsString, c_char, c_int, c_long};
use std::fs::{self, File, Metadata};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub const EXECUTE: u64 = 1;
pub const READ_FILE: u64 = 1 << 2;
pub const READ_DIR: u64 = 1 << 3;
pub const IOCTL_DEV: u64 = 1 << 15;
const RESOLVE_UNIX: u64 = 1 << 16;
const CLOSE_RANGE: c_long = 436;
const CREATE: c_long = 444;
const ADD_RULE: c_long = 445;
const RESTRICT_SELF: c_long = 446;
const AT_FDCWD: c_int = -100;
const O_PATH: c_int = 0x200000;
const O_CLOEXEC: c_int = 0x80000;
const O_NOFOLLOW: c_int = if cfg!(target_arch = "aarch64") {
    0x8000
} else {
    0x20000
};

unsafe extern "C" {
    fn syscall(number: c_long, ...) -> c_long;
    fn prctl(option: c_int, ...) -> c_int;
    fn openat(dir: c_int, name: *const c_char, flags: c_int, ...) -> c_int;
    fn mkdirat(dir: c_int, name: *const c_char, mode: u32) -> c_int;
    fn readlinkat(dir: c_int, name: *const c_char, buf: *mut u8, size: usize) -> isize;
    fn fchdir(fd: c_int) -> c_int;
    fn geteuid() -> u32;
}

fn checked(n: c_long) -> io::Result<c_long> {
    if n < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(n)
    }
}

#[repr(C, packed)]
struct PathRule {
    access: u64,
    parent_fd: i32,
}

pub struct Policy {
    fd: File,
    pub directory: u64,
    pub file: u64,
}

fn attributes(abi: c_long, schedule: bool) -> io::Result<([u64; 3], usize)> {
    if !schedule && abi < 6 {
        return Err(refuse("Landlock ABI >= 6 required"));
    }
    let (fs, size) = match abi {
        0 => return Err(refuse("Landlock ABI >= 1 required")),
        1 => ((1 << 13) - 1, 8usize),
        2 => ((1 << 14) - 1, 8),
        3 => ((1 << 15) - 1, 8),
        4 => ((1 << 15) - 1, 16),
        5 => ((1 << 16) - 1, 16),
        6..=8 => ((1 << 16) - 1, 24),
        _ => ((1 << 17) - 1, 24),
    };
    // Isolate abstract UNIX sockets and signals where supported. On ABI
    // 9+ also handle pathname sockets without granting outside endpoints.
    let attrs: [u64; 3] = [fs, 0, if abi >= 6 { 3 } else { 0 }];
    Ok((attrs, size))
}

fn directory_rights(fs: u64) -> u64 {
    fs & !((1 << 6) | (1 << 11) | RESOLVE_UNIX)
}

impl Policy {
    pub fn start(schedule: bool) -> io::Result<Self> {
        // Also close inherited descriptors above a lowered RLIMIT_NOFILE.
        // SAFETY: the launcher owns only stdio. Both syscalls take scalars.
        let abi = unsafe {
            checked(syscall(CLOSE_RANGE, 3u32, u32::MAX, 0u32))?;
            checked(syscall(CREATE, 0usize, 0usize, 1u32))?
        };
        let (attrs, size) = attributes(abi, schedule)?;
        let fs = attrs[0];
        // SAFETY: size never exceeds attrs. Success returns a new ruleset fd.
        let fd = unsafe {
            let raw = checked(syscall(CREATE, attrs.as_ptr(), size, 0u32))?;
            File::from_raw_fd(raw as i32)
        };
        Ok(Self {
            fd,
            directory: directory_rights(fs),
            file: fs & (EXECUTE | 2 | READ_FILE | (1 << 14) | IOCTL_DEV),
        })
    }

    pub fn grant(&self, file: &File, access: u64) -> io::Result<()> {
        let rule = PathRule {
            access,
            parent_fd: file.as_raw_fd(),
        };
        // SAFETY: both owned descriptors and the packed path rule live
        // through this synchronous LANDLOCK_RULE_PATH_BENEATH operation.
        checked(unsafe {
            syscall(
                ADD_RULE,
                self.fd.as_raw_fd(),
                1u32,
                &rule as *const PathRule,
                0u32,
            )
        })?;
        Ok(())
    }

    pub fn enforce(self) -> io::Result<()> {
        // SAFETY: no pointers, and the owned ruleset remains open until return.
        unsafe {
            checked(prctl(38, 1usize, 0usize, 0usize, 0usize) as c_long)?;
            checked(syscall(RESTRICT_SELF, self.fd.as_raw_fd(), 0u32))?;
        }
        Ok(())
    }
}

pub type Key = (u64, u64);
pub fn key(m: &Metadata) -> Key {
    (m.dev(), m.ino())
}

pub fn component(parent: &File, name: &OsStr) -> io::Result<File> {
    if name.is_empty() || name.as_bytes().contains(&b'/') || name == "." || name == ".." {
        return Err(refuse("invalid path component"));
    }
    let name = CString::new(name.as_bytes())?;
    // SAFETY: name is NUL-terminated and the directory is pinned. A link
    // itself may be opened with O_PATH, so callers inspect the object type.
    unsafe {
        let n = openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            O_PATH | O_NOFOLLOW | O_CLOEXEC,
        );
        checked(n as c_long)?;
        Ok(File::from_raw_fd(n))
    }
}

pub fn pin(path: &Path) -> io::Result<File> {
    if !path.is_absolute() {
        return Err(refuse("expected absolute path"));
    }
    // Open `/` with O_PATH so pinning paths works even inside a split-root
    // outer Landlock domain (e.g., schedule-landlock spawning ACP landlock)
    // where `/` itself does not carry READ_DIR.
    // SAFETY: AT_FDCWD with a NUL-terminated static literal opens `/` without
    // reading directory contents; the resulting descriptor is close-on-exec.
    let mut file = unsafe {
        let n = openat(AT_FDCWD, c"/".as_ptr(), O_PATH | O_CLOEXEC);
        checked(n as c_long)?;
        File::from_raw_fd(n)
    };
    for part in path.iter().skip(1) {
        file = component(&file, part)?;
    }
    Ok(file)
}

pub fn entries(dir: &File) -> io::Result<fs::ReadDir> {
    // Enumerate the pinned directory. All child opens still use openat.
    fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))
}

pub fn readlink(link: &File) -> io::Result<PathBuf> {
    let mut buf = vec![0; 4096];
    // SAFETY: AT_EMPTY_PATH reads the pinned symlink itself. The kernel
    // writes at most buf.len() bytes and does not append a terminator.
    let n = unsafe { readlinkat(link.as_raw_fd(), c"".as_ptr(), buf.as_mut_ptr(), buf.len()) };
    let len = checked(n as c_long)? as usize;
    if len == buf.len() {
        return Err(refuse("symlink target too long"));
    }
    buf.truncate(len);
    Ok(PathBuf::from(OsString::from_vec(buf)))
}

pub fn private_home(parent: &File, name: &str) -> io::Result<File> {
    let value = CString::new(name)?;
    // SAFETY: name is a generated single scope component. Whether newly
    // created or already present, re-open and check the same pinned child.
    let status = unsafe { mkdirat(parent.as_raw_fd(), value.as_ptr(), 0o700) };
    if status != 0 {
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::AlreadyExists {
            return Err(err);
        }
    }
    let fd = component(parent, OsStr::new(name))?;
    let meta = fd.metadata()?;
    if !meta.is_dir() || meta.uid() != unsafe { geteuid() } || meta.mode() & 0o7777 != 0o700 {
        return Err(refuse("unsafe scope home"));
    }
    Ok(fd)
}

pub fn enter(dir: &File) -> io::Result<()> {
    // SAFETY: use the same descriptor that received the vault grant.
    checked(unsafe { fchdir(dir.as_raw_fd()) } as c_long)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kernel_layouts_and_rights() {
        assert_eq!(std::mem::size_of::<PathRule>(), 12);
        assert!(attributes(0, true).is_err());
        assert!(attributes(5, false).is_err());
        for (abi, bits, size) in [
            (1, 13, 8),
            (2, 14, 8),
            (3, 15, 8),
            (4, 15, 16),
            (5, 16, 16),
            (6, 16, 24),
            (8, 16, 24),
            (9, 17, 24),
            (12, 17, 24),
        ] {
            let (attrs, len) = attributes(abi, true).unwrap();
            assert_eq!(len, size);
            assert_eq!(attrs, [(1 << bits) - 1, 0, if abi < 6 { 0 } else { 3 }]);
            assert_eq!(
                directory_rights(attrs[0]) & (RESOLVE_UNIX | (1 << 6) | (1 << 11)),
                0
            );
        }
    }
}
