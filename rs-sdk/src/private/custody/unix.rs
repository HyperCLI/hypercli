// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
use super::{io, Error, File, OsStr, Path, Result};
use std::ffi::{CStr, CString};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::{
    ffi::OsStrExt,
    fs::{MetadataExt, PermissionsExt},
};

pub(super) struct Directory(File);

fn component(name: &OsStr) -> io::Result<CString> {
    CString::new(name.as_bytes()).map_err(Into::into)
}

fn open_at(dir: RawFd, name: &CStr, flags: i32) -> io::Result<File> {
    // All callers pass a single component or the fixed starting directory.
    let fd = unsafe {
        libc::openat(
            dir,
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC | libc::O_NOCTTY,
            0o600 as libc::c_uint,
        )
    };
    if fd < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { File::from_raw_fd(fd) })
    }
}

impl Directory {
    pub(super) fn open(path: &Path, create: bool) -> io::Result<Self> {
        // Darwin's system-owned /tmp and /var aliases are common in temp_dir().
        #[cfg(target_os = "macos")]
        let normalized = ["tmp", "var", "etc"].into_iter().find_map(|name| {
            path.strip_prefix(Path::new("/").join(name))
                .ok()
                .map(|tail| Path::new("/private").join(name).join(tail))
        });
        #[cfg(target_os = "macos")]
        let path = normalized.as_deref().unwrap_or(path);
        let start = if path.is_absolute() { c"/" } else { c"." };
        let flags = libc::O_RDONLY | libc::O_DIRECTORY;
        let mut dir = open_at(libc::AT_FDCWD, start, flags)?;
        for part in path.components() {
            if matches!(
                part,
                std::path::Component::RootDir | std::path::Component::CurDir
            ) {
                continue;
            }
            let name = component(part.as_os_str())?;
            let parent = dir.as_raw_fd();
            dir = match open_at(parent, &name, flags) {
                Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                    let created = unsafe { libc::mkdirat(parent, name.as_ptr(), 0o700) } == 0;
                    if !created {
                        let error = io::Error::last_os_error();
                        if error.kind() != io::ErrorKind::AlreadyExists {
                            return Err(error);
                        }
                    }
                    let child = open_at(parent, &name, flags)?;
                    if created {
                        // mkdirat does not bind us to the reopened inode. Refuse
                        // insufficient permissions instead of changing them.
                        let meta = child.metadata()?;
                        if meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o777 != 0o700
                        {
                            return Err(io::ErrorKind::PermissionDenied.into());
                        }
                    }
                    child
                }
                other => other?,
            };
        }
        let metadata = dir.metadata()?;
        if metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o022 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        #[cfg(target_os = "macos")]
        check_acl(&dir, true)?;
        Ok(Self(dir))
    }

    pub(super) fn sync(&self) -> io::Result<()> {
        self.0.sync_all()
    }

    pub(super) fn open_file(&self, name: &OsStr) -> io::Result<File> {
        open_at(self.0.as_raw_fd(), &component(name)?, libc::O_RDONLY)
    }

    pub(super) fn create(&self, name: &OsStr) -> io::Result<File> {
        open_at(
            self.0.as_raw_fd(),
            &component(name)?,
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        )
    }

    fn owned_mode(&self, file: &File) -> Result<u32> {
        let metadata = file.metadata().map_err(|_| Error::Custody("stat".into()))?;
        if !metadata.is_file()
            || metadata.dev()
                != self
                    .0
                    .metadata()
                    .map_err(|_| Error::Custody("directory stat".into()))?
                    .dev()
            || metadata.nlink() != 1
            || metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err(Error::Custody("expected an owned single-link file".into()));
        }
        Ok(metadata.mode() & 0o7777)
    }

    pub(super) fn open_lock(&self, name: &OsStr) -> io::Result<super::LockFile> {
        let name = component(name)?;
        let dir = self.0.as_raw_fd();
        let create = libc::O_RDWR | libc::O_CREAT | libc::O_EXCL;
        let (file, created) = match open_at(dir, &name, create) {
            Ok(file) => (file, true),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                (open_at(dir, &name, libc::O_RDWR)?, false)
            }
            Err(e) => return Err(e),
        };
        // Legacy PID files can be readable by others, but never writable.
        let mode = self
            .owned_mode(&file)
            .map_err(|_| io::ErrorKind::PermissionDenied)?;
        if mode & 0o022 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        #[cfg(target_os = "macos")]
        check_acl(&file, true)?;
        Ok(super::LockFile { file, created })
    }

    pub(super) fn validate(&self, file: &File) -> Result<()> {
        let mode = self.owned_mode(file)?;
        if mode != 0o600 {
            return Err(Error::Custody(format!("mode {mode:o} is not 0600")));
        }
        #[cfg(target_os = "macos")]
        check_acl(file, false).map_err(|_| Error::Custody("file ACL refused".into()))?;
        Ok(())
    }

    pub(super) fn validate_created(&self, file: &File) -> Result<()> {
        // The exclusive staging descriptor is ours, even under a restrictive umask.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|_| Error::Custody("private file permissions".into()))?;
        self.validate(file)
    }

    fn matches(&self, tmp: &CStr, file: &File) -> io::Result<bool> {
        let mut entry = std::mem::MaybeUninit::uninit();
        if unsafe {
            libc::fstatat(
                self.0.as_raw_fd(),
                tmp.as_ptr(),
                entry.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        let stat = unsafe { entry.assume_init() };
        let mut opened = std::mem::MaybeUninit::uninit();
        if unsafe { libc::fstat(file.as_raw_fd(), opened.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let opened = unsafe { opened.assume_init() };
        Ok(stat.st_ino == opened.st_ino && stat.st_dev == opened.st_dev)
    }

    pub(super) fn discard(&self, tmp: &OsStr, file: &File) {
        if let Ok(name) = component(tmp) {
            if self.matches(&name, file).unwrap_or(false) {
                unsafe { libc::unlinkat(self.0.as_raw_fd(), name.as_ptr(), 0) };
            }
        }
    }

    pub(super) fn commit(
        &self,
        tmp: &OsStr,
        file: &File,
        name: &OsStr,
        replace: bool,
    ) -> io::Result<()> {
        let dir = self.0.as_raw_fd();
        let src = component(tmp)?;
        let dst = component(name)?;
        if !self.matches(&src, file)? || self.validate(file).is_err() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let status = if replace {
            unsafe { libc::renameat(dir, src.as_ptr(), dir, dst.as_ptr()) }
        } else {
            #[cfg(target_vendor = "apple")]
            unsafe {
                libc::renameatx_np(dir, src.as_ptr(), dir, dst.as_ptr(), libc::RENAME_EXCL)
            }
            #[cfg(any(target_os = "linux", target_os = "android"))]
            unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    dir,
                    src.as_ptr(),
                    dir,
                    dst.as_ptr(),
                    libc::RENAME_NOREPLACE,
                ) as i32
            }
            #[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
            {
                if unsafe { libc::linkat(dir, src.as_ptr(), dir, dst.as_ptr(), 0) } != 0 {
                    return Err(io::Error::last_os_error());
                }
                unsafe { libc::unlinkat(dir, src.as_ptr(), 0) }
            }
        };
        if status == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }
}

// Darwin's extended allow entries can grant rights beyond POSIX mode bits.
#[cfg(target_os = "macos")]
fn check_acl(file: &File, allow_read: bool) -> io::Result<()> {
    use std::ffi::c_void;
    type Ptr = *mut c_void;
    unsafe extern "C" {
        fn acl_get_fd_np(fd: i32, kind: i32) -> Ptr;
        fn acl_get_entry(acl: Ptr, which: i32, entry: *mut Ptr) -> i32;
        fn acl_get_tag_type(entry: Ptr, tag: *mut i32) -> i32;
        fn acl_get_permset(entry: Ptr, perms: *mut Ptr) -> i32;
        fn acl_get_perm_np(perms: Ptr, perm: u32) -> i32;
        fn acl_free(acl: Ptr) -> i32;
    }
    // sys/acl.h: ACL_TYPE_EXTENDED, ACL_FIRST_ENTRY, ACL_NEXT_ENTRY.
    unsafe {
        let acl = acl_get_fd_np(file.as_raw_fd(), 0x100);
        if acl.is_null() {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(libc::ENOENT) {
                Ok(())
            } else {
                Err(error)
            };
        }
        let mut entry = std::ptr::null_mut();
        let mut which = 0;
        let mut valid = true;
        while acl_get_entry(acl, which, &raw mut entry) == 0 {
            which = -1;
            let mut tag = 0;
            let mut perms = std::ptr::null_mut();
            // Deny entries grant no rights. Directories and PID files permit read access.
            if acl_get_tag_type(entry, &raw mut tag) != 0
                || (tag != 2
                    && (!allow_read
                        || acl_get_permset(entry, &raw mut perms) != 0
                        || [2, 4, 5, 6, 8, 10, 12, 13]
                            .iter()
                            .any(|bit| acl_get_perm_np(perms, 1 << bit) != 0)))
            {
                valid = false;
                break;
            }
        }
        acl_free(acl);
        if valid {
            Ok(())
        } else {
            Err(io::ErrorKind::PermissionDenied.into())
        }
    }
}
