// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Resolve one component at a time against the open directory. NT relative
//! opens and renames keep both names rooted there, including on replacement.
use super::{io, Error, File, OsStr, Path, Result};
use std::mem::{offset_of, size_of};
use std::os::windows::{
    ffi::OsStrExt,
    fs::OpenOptionsExt,
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use std::path::{Component, Prefix};
use std::ptr::{null, null_mut};
use windows_sys::{
    Wdk::{Foundation::OBJECT_ATTRIBUTES, Storage::FileSystem as nt},
    Win32::{
        Foundation::{
            GetLastError, LocalFree, RtlNtStatusToDosError, ERROR_NO_TOKEN, ERROR_SUCCESS,
            GENERIC_ALL, GENERIC_EXECUTE, GENERIC_READ, HLOCAL, NTSTATUS, OBJ_CASE_INSENSITIVE,
            UNICODE_STRING,
        },
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                GetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            EqualSid, GetAce, GetSecurityDescriptorControl, GetTokenInformation, IsValidAcl,
            IsValidSid, IsWellKnownSid, TokenUser, WinBuiltinAdministratorsSid, WinLocalSystemSid,
            ACCESS_ALLOWED_ACE, ACE_HEADER, DACL_SECURITY_INFORMATION, INHERIT_ONLY_ACE,
            OWNER_SECURITY_INFORMATION, PSID, SE_DACL_PROTECTED, TOKEN_QUERY, TOKEN_USER,
        },
        Storage::FileSystem::{
            FileDispositionInfo, GetFileInformationByHandle, GetFileType,
            GetVolumeInformationByHandleW, SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
            DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES,
            FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
            FILE_TYPE_DISK, READ_CONTROL, SYNCHRONIZE,
        },
        System::{
            SystemServices::{
                ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE, FILE_PERSISTENT_ACLS,
            },
            Threading::{GetCurrentProcess, GetCurrentThread, OpenProcessToken, OpenThreadToken},
            IO::IO_STATUS_BLOCK,
        },
    },
};

fn refused() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn status(code: NTSTATUS) -> io::Result<()> {
    if code < 0 {
        Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(code) }.cast_signed(),
        ))
    } else {
        Ok(())
    }
}

struct Local(HLOCAL);

impl Drop for Local {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

fn descriptor(sddl: &str) -> io::Result<Local> {
    let wide: Vec<_> = sddl.encode_utf16().chain([0]).collect();
    let mut sd = null_mut();
    unsafe {
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide.as_ptr(),
            SDDL_REVISION_1,
            &raw mut sd,
            null_mut(),
        ))?;
    }
    Ok(Local(sd))
}

// Keep the token buffer alive: TOKEN_USER points inside that allocation.
struct User(Vec<usize>);

impl User {
    fn current() -> io::Result<Self> {
        unsafe {
            let mut raw = null_mut();
            if OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &raw mut raw) == 0 {
                if GetLastError() != ERROR_NO_TOKEN {
                    return Err(refused());
                }
                check(OpenProcessToken(
                    GetCurrentProcess(),
                    TOKEN_QUERY,
                    &raw mut raw,
                ))?;
            }
            let token = OwnedHandle::from_raw_handle(raw);
            let mut len = 0;
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                null_mut(),
                0,
                &raw mut len,
            );
            if (len as usize) < size_of::<TOKEN_USER>() {
                return Err(refused());
            }
            let mut data = vec![0usize; (len as usize).div_ceil(size_of::<usize>())];
            check(GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                data.as_mut_ptr().cast(),
                len,
                &raw mut len,
            ))?;
            Ok(Self(data))
        }
    }

    fn sid(&self) -> PSID {
        unsafe { (*self.0.as_ptr().cast::<TOKEN_USER>()).User.Sid }
    }

    fn sid_text(&self) -> io::Result<String> {
        unsafe {
            let mut text = null_mut();
            check(ConvertSidToStringSidW(self.sid(), &raw mut text))?;
            let _allocation = Local(text.cast());
            let mut len = 0;
            while *text.add(len) != 0 {
                len += 1;
            }
            String::from_utf16(std::slice::from_raw_parts(text, len)).map_err(|_| refused())
        }
    }

    fn private_descriptor(&self) -> io::Result<Local> {
        let sid = self.sid_text()?;
        // Protected DACL, explicit owner even under an elevated token.
        descriptor(&format!("O:{sid}D:P(A;;FA;;;{sid})"))
    }

    fn check_acl(&self, file: &File, kind: Kind, created: bool) -> io::Result<()> {
        unsafe {
            let mut owner = null_mut();
            let mut acl = null_mut();
            let mut sd = null_mut();
            let result = GetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &raw mut owner,
                null_mut(),
                &raw mut acl,
                null_mut(),
                &raw mut sd,
            );
            if result != ERROR_SUCCESS {
                return Err(refused());
            }
            let _allocation = Local(sd);
            if owner.is_null()
                || EqualSid(owner, self.sid()) == 0
                || acl.is_null()
                || IsValidAcl(acl) == 0
            {
                return Err(refused());
            }
            let mut owner_access = false;
            if created {
                let mut control = 0;
                check(GetSecurityDescriptorControl(sd, &raw mut control, &mut 0))?;
                if control & SE_DACL_PROTECTED == 0 || (*acl).AceCount != 1 {
                    return Err(refused());
                }
            }
            for index in 0..u32::from((*acl).AceCount) {
                let mut raw = null_mut();
                check(GetAce(acl, index, &raw mut raw))?;
                let header = &*raw.cast::<ACE_HEADER>();
                if u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0
                    || u32::from(header.AceType) == ACCESS_DENIED_ACE_TYPE
                {
                    continue;
                }
                if u32::from(header.AceType) != ACCESS_ALLOWED_ACE_TYPE
                    || usize::from(header.AceSize) < offset_of!(ACCESS_ALLOWED_ACE, SidStart) + 8
                {
                    return Err(refused());
                }
                let ace = &*raw.cast::<ACCESS_ALLOWED_ACE>();
                let sid: PSID = std::ptr::addr_of!((*raw.cast::<ACCESS_ALLOWED_ACE>()).SidStart)
                    .cast_mut()
                    .cast();
                let sid_len = 8 + 4 * usize::from(*sid.cast::<u8>().add(1));
                if offset_of!(ACCESS_ALLOWED_ACE, SidStart) + sid_len > usize::from(header.AceSize)
                    || IsValidSid(sid) == 0
                {
                    return Err(refused());
                }
                if EqualSid(sid, self.sid()) != 0 {
                    let required = if kind == Kind::Directory {
                        FILE_TRAVERSE
                    } else {
                        FILE_READ_DATA
                    };
                    owner_access |= ace.Mask & (required | GENERIC_READ | GENERIC_ALL) != 0;
                    continue;
                }
                // Standard profile directories and legacy private files may
                // also grant the two privileged Windows maintenance principals.
                if IsWellKnownSid(sid, WinLocalSystemSid) != 0
                    || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) != 0
                {
                    continue;
                }
                let read_only =
                    FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | GENERIC_READ | GENERIC_EXECUTE;
                if kind == Kind::Secret || ace.Mask & !read_only != 0 {
                    return Err(refused());
                }
            }
            if !owner_access {
                return Err(refused());
            }
        }
        Ok(())
    }
}

fn inspect(file: &File, directory: bool) -> io::Result<()> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe {
        if GetFileType(file.as_raw_handle()) != FILE_TYPE_DISK {
            return Err(refused());
        }
        check(GetFileInformationByHandle(
            file.as_raw_handle(),
            &raw mut info,
        ))?;
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
        || (!directory && info.nNumberOfLinks != 1)
    {
        return Err(refused());
    }
    Ok(())
}

fn component(name: &OsStr) -> io::Result<Vec<u16>> {
    let wide: Vec<_> = name.encode_wide().collect();
    // No streams, embedded separators, trailing Win32 aliases or NULs.
    if wide.is_empty()
        || wide.len() > 255
        || wide.iter().any(|v| matches!(*v, 0 | 47 | 58 | 92))
        || matches!(wide.last(), Some(32 | 46))
    {
        return Err(refused());
    }
    Ok(wide)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Directory,
    Secret,
    Append,
    Lock,
    SenderLock,
}

pub(super) struct Directory {
    handle: File,
    user: User,
}

impl Directory {
    pub(super) fn open(path: &Path, create: bool) -> io::Result<Self> {
        let absolute = std::path::absolute(path)?;
        let mut parts = absolute.components();
        let Some(Component::Prefix(prefix)) = parts.next() else {
            return Err(refused());
        };
        if !matches!(
            prefix.kind(),
            Prefix::Disk(_) | Prefix::VerbatimDisk(_) | Prefix::UNC(..) | Prefix::VerbatimUNC(..)
        ) || parts.next() != Some(Component::RootDir)
        {
            return Err(refused());
        }
        let mut root = prefix.as_os_str().to_os_string();
        root.push("\\");
        let handle = File::options()
            .access_mode(FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(root)?;
        inspect(&handle, true)?;
        let mut dir = Self {
            handle,
            user: User::current()?,
        };
        for part in parts {
            let Component::Normal(name) = part else {
                return Err(refused());
            };
            dir.handle = match dir.child(name, Kind::Directory, None) {
                Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                    let sd = dir.user.private_descriptor()?;
                    match dir.child(name, Kind::Directory, Some(&sd)) {
                        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                            dir.child(name, Kind::Directory, None)?
                        }
                        other => {
                            let created = other?;
                            dir.user.check_acl(&created, Kind::Directory, true)?;
                            created
                        }
                    }
                }
                other => other?,
            };
            inspect(&dir.handle, true)?;
        }
        dir.user.check_acl(&dir.handle, Kind::Directory, false)?;
        let mut flags = 0;
        unsafe {
            check(GetVolumeInformationByHandleW(
                dir.handle.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                null_mut(),
                &raw mut flags,
                null_mut(),
                0,
            ))?;
        }
        if flags & FILE_PERSISTENT_ACLS == 0 {
            return Err(refused());
        }
        Ok(dir)
    }

    fn child(&self, name: &OsStr, kind: Kind, sd: Option<&Local>) -> io::Result<File> {
        let mut wide = component(name)?;
        let bytes = u16::try_from(wide.len() * 2).map_err(|_| refused())?;
        let string = UNICODE_STRING {
            Length: bytes,
            MaximumLength: bytes,
            Buffer: wide.as_mut_ptr(),
        };
        let attributes = OBJECT_ATTRIBUTES {
            Length: size_of::<OBJECT_ATTRIBUTES>().try_into().unwrap(),
            RootDirectory: self.handle.as_raw_handle(),
            ObjectName: &raw const string,
            Attributes: OBJ_CASE_INSENSITIVE,
            SecurityDescriptor: sd.map_or(null(), |d| d.0.cast()),
            ..Default::default()
        };
        let (access, options) = if kind == Kind::Directory {
            (
                FILE_READ_ATTRIBUTES | FILE_TRAVERSE | READ_CONTROL | SYNCHRONIZE,
                nt::FILE_DIRECTORY_FILE,
            )
        } else if kind == Kind::Append {
            (
                FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES | DELETE,
                nt::FILE_NON_DIRECTORY_FILE,
            )
        } else if matches!(kind, Kind::Lock | Kind::SenderLock) {
            (
                FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                nt::FILE_NON_DIRECTORY_FILE,
            )
        } else if sd.is_some() {
            (
                FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES | DELETE,
                nt::FILE_NON_DIRECTORY_FILE,
            )
        } else {
            (FILE_GENERIC_READ, nt::FILE_NON_DIRECTORY_FILE)
        };
        let mut handle = null_mut();
        let mut iosb = IO_STATUS_BLOCK::default();
        unsafe {
            status(nt::NtCreateFile(
                &raw mut handle,
                access,
                &raw const attributes,
                &raw mut iosb,
                null(),
                FILE_ATTRIBUTE_NORMAL,
                if kind == Kind::Lock || (sd.is_some() && kind == Kind::Secret) {
                    0
                } else if kind == Kind::Append {
                    FILE_SHARE_READ
                } else if kind == Kind::SenderLock {
                    FILE_SHARE_READ | FILE_SHARE_WRITE
                } else {
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
                },
                if matches!(kind, Kind::Lock | Kind::SenderLock) {
                    nt::FILE_OPEN_IF
                } else if sd.is_some() {
                    nt::FILE_CREATE
                } else {
                    nt::FILE_OPEN
                },
                options | nt::FILE_SYNCHRONOUS_IO_NONALERT | nt::FILE_OPEN_REPARSE_POINT,
                null(),
                0,
            ))?;
            let file = File::from_raw_handle(handle);
            if matches!(kind, Kind::Lock | Kind::SenderLock) {
                // FILE_OPEN_IF reports whether our protected descriptor was applied.
                const FILE_CREATED: usize = 2;
                inspect(&file, false)?;
                self.user
                    .check_acl(&file, kind, iosb.Information == FILE_CREATED)?;
            }
            Ok(file)
        }
    }

    pub(super) fn open_file(&self, name: &OsStr) -> io::Result<File> {
        self.child(name, Kind::Secret, None)
    }

    pub(super) fn create(&self, name: &OsStr) -> io::Result<File> {
        self.child(name, Kind::Secret, Some(&self.user.private_descriptor()?))
    }

    pub(super) fn open_lock(&self, name: &OsStr) -> io::Result<super::LockFile> {
        let file = self.child(name, Kind::Lock, Some(&self.user.private_descriptor()?))?;
        Ok(super::LockFile { file })
    }

    pub(super) fn open_sender_lock(&self, name: &OsStr) -> io::Result<File> {
        self.child(
            name,
            Kind::SenderLock,
            Some(&self.user.private_descriptor()?),
        )
    }

    pub(super) fn validate(&self, file: &File) -> Result<()> {
        inspect(file, false)
            .and_then(|()| self.user.check_acl(file, Kind::Secret, false))
            .map_err(|_| Error::Custody("file or ACL refused".into()))
    }

    pub(super) fn validate_created(&self, file: &File) -> Result<()> {
        inspect(file, false)
            .and_then(|()| self.user.check_acl(file, Kind::Secret, true))
            .map_err(|_| Error::Custody("private file creation refused".into()))
    }

    #[allow(clippy::unused_self)] // Unix needs the parent; Windows deletes by handle.
    pub(super) fn discard(&self, _: &OsStr, file: &File) {
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                std::ptr::from_ref(&info).cast(),
                size_of::<FILE_DISPOSITION_INFO>().try_into().unwrap(),
            );
        }
    }

    pub(super) fn commit(
        &self,
        _: &OsStr,
        file: &File,
        name: &OsStr,
        replace: bool,
    ) -> io::Result<()> {
        self.rename(file, name, nt::FileRenameInformation, u32::from(replace))
    }

    fn rename(
        &self,
        file: &File,
        name: &OsStr,
        class: nt::FILE_INFORMATION_CLASS,
        flags: u32,
    ) -> io::Result<()> {
        let wide = component(name)?;
        let len = wide.len() * 2;
        let size = size_of::<nt::FILE_RENAME_INFORMATION>() + len;
        // Aligned storage for the variable-length, byte-counted UTF-16 name.
        let mut data = vec![0usize; size.div_ceil(size_of::<usize>())];
        let info = data.as_mut_ptr().cast::<nt::FILE_RENAME_INFORMATION>();
        unsafe {
            (*info).Anonymous.Flags = flags;
            (*info).RootDirectory = self.handle.as_raw_handle();
            (*info).FileNameLength = len.try_into().map_err(|_| refused())?;
            let dest = info
                .byte_add(offset_of!(nt::FILE_RENAME_INFORMATION, FileName))
                .cast::<u16>();
            std::ptr::copy_nonoverlapping(wide.as_ptr(), dest, wide.len());
            status(nt::NtSetInformationFile(
                file.as_raw_handle(),
                &mut IO_STATUS_BLOCK::default(),
                info.cast(),
                size.try_into().map_err(|_| refused())?,
                class,
            ))
        }
    }
}

/// Open a protected, owner-only file for concurrent snapshot reads.
///
/// # Errors
/// Refuses missing or unsafe paths, links and non-private ACLs.
pub fn open_private_reader(path: &Path) -> io::Result<File> {
    let (parent, name) = super::parts(path).map_err(|_| refused())?;
    let dir = Directory::open(parent, false)?;
    let file = dir.open_file(name)?;
    dir.validate_created(&file).map_err(|_| refused())?;
    Ok(file)
}

/// Exclusive writer with concurrent readers and handle-relative rotation.
pub struct PrivateAppendFile {
    dir: Directory,
    name: std::ffi::OsString,
    file: File,
}

impl PrivateAppendFile {
    /// Append to a protected owner-only file or create it privately.
    ///
    /// # Errors
    /// Refuses unsafe paths, linked files, unprotected ACLs and concurrent writers.
    pub fn open(path: &Path) -> io::Result<Self> {
        use io::{Seek, SeekFrom};
        let (parent, name) = super::parts(path).map_err(|_| refused())?;
        let dir = Directory::open(parent, true)?;
        let mut file = match dir.child(name, Kind::Append, None) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                dir.child(name, Kind::Append, Some(&dir.user.private_descriptor()?))?
            }
            other => other?,
        };
        dir.validate_created(&file).map_err(|_| refused())?;
        file.seek(SeekFrom::End(0))?;
        Ok(Self {
            dir,
            name: name.into(),
            file,
        })
    }

    /// The validated writer, positioned at the end of the file.
    #[must_use]
    pub fn writer(&self) -> &File {
        &self.file
    }

    /// Move the open file to its `.1` sibling and start a fresh private file.
    ///
    /// # Errors
    /// Refuses unsafe targets. On any failure the caller must discard this writer.
    pub fn rotate(&mut self) -> io::Result<()> {
        let mut previous = self.name.clone();
        previous.push(".1");
        match self.dir.open_file(&previous) {
            Ok(file) => self.dir.validate_created(&file).map_err(|_| refused())?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        // A tail reader can still hold the previous generation. Replace the
        // directory entry while leaving that reader on its original file.
        self.dir.rename(
            &self.file,
            &previous,
            nt::FileRenameInformationEx,
            nt::FILE_RENAME_REPLACE_IF_EXISTS | nt::FILE_RENAME_POSIX_SEMANTICS,
        )?;
        let file = self.dir.child(
            &self.name,
            Kind::Append,
            Some(&self.dir.user.private_descriptor()?),
        )?;
        self.dir.validate_created(&file).map_err(|_| refused())?;
        self.file = file;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private::custody::{load_key_set_if_present, read_secret_bytes, write_secret_bytes};
    use windows_sys::Win32::{
        Foundation::GENERIC_WRITE,
        Security::{
            Authorization::SetSecurityInfo, GetSecurityDescriptorDacl,
            PROTECTED_DACL_SECURITY_INFORMATION,
        },
        Storage::FileSystem::WRITE_DAC,
    };

    fn change_acl(path: &Path, extra: Option<&str>) {
        let file = File::options()
            .access_mode(WRITE_DAC | READ_CONTROL)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .unwrap();
        let sid = User::current().unwrap().sid_text().unwrap();
        let sd = extra.map(|ace| descriptor(&format!("D:P(A;;FA;;;{sid}){ace}")).unwrap());
        let mut acl = null_mut();
        unsafe {
            if let Some(sd) = &sd {
                check(GetSecurityDescriptorDacl(
                    sd.0,
                    &mut 0,
                    &raw mut acl,
                    &mut 0,
                ))
                .unwrap();
            }
            assert_eq!(
                SetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    acl,
                    null()
                ),
                ERROR_SUCCESS
            );
        }
    }

    fn assert_protected(path: &Path) {
        let file = File::options()
            .access_mode(READ_CONTROL)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .unwrap();
        let mut sd = null_mut();
        let mut acl = null_mut();
        unsafe {
            assert_eq!(
                GetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    &raw mut acl,
                    null_mut(),
                    &raw mut sd
                ),
                ERROR_SUCCESS
            );
            let _allocation = Local(sd);
            let mut control = 0;
            check(GetSecurityDescriptorControl(sd, &raw mut control, &mut 0)).unwrap();
            assert_ne!(control & SE_DACL_PROTECTED, 0);
            assert!(!acl.is_null());
            assert_eq!((*acl).AceCount, 1);
        }
    }

    #[test]
    fn private_append_preserves_open_readers_and_rejects_unsafe_files() {
        use std::io::{Read, Write};
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().join("private");
        let path = parent.join("log");
        let mut writer = PrivateAppendFile::open(&path).unwrap();
        writer.writer().write_all(b"first").unwrap();
        assert!(PrivateAppendFile::open(&path).is_err());
        let mut reader = open_private_reader(&path).unwrap();
        writer.rotate().unwrap();
        writer.writer().write_all(b"second").unwrap();
        let previous = parent.join("log.1");
        let mut previous_reader = open_private_reader(&previous).unwrap();
        writer.rotate().unwrap();
        writer.writer().write_all(b"third").unwrap();
        assert_eq!(std::fs::read(&previous).unwrap(), b"second");
        writer.rotate().unwrap();
        writer.writer().write_all(b"fourth").unwrap();
        assert_eq!(std::fs::read(&previous).unwrap(), b"third");
        drop(writer);
        assert_protected(&path);
        assert_protected(&previous);
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"first");
        bytes.clear();
        previous_reader.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"first");
        drop(previous_reader);
        drop(reader);
        let writer = PrivateAppendFile::open(&path).unwrap();
        writer.writer().write_all(b"+").unwrap();
        drop(writer);
        assert_eq!(std::fs::read(&path).unwrap(), b"fourth+");
        let link = root.path().join("link");
        std::fs::hard_link(&path, &link).unwrap();
        assert!(PrivateAppendFile::open(&path).is_err());
        assert!(open_private_reader(&path).is_err());
        std::fs::remove_file(link).unwrap();
        for ace in [Some("(A;;FR;;;WD)"), None] {
            change_acl(&path, ace);
            assert!(PrivateAppendFile::open(&path).is_err());
            assert!(open_private_reader(&path).is_err());
        }
    }

    #[test]
    fn inherited_read_grants_never_reach_created_or_replaced_secrets() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().join("private");
        let path = parent.join("keys");
        write_secret_bytes(&path, b"one").unwrap();
        assert_protected(&parent);
        assert_protected(&path);
        change_acl(&parent, Some("(A;OICI;FR;;;WD)"));
        write_secret_bytes(&path, b"two").unwrap();
        assert_protected(&path);
        assert_eq!(read_secret_bytes(&path).unwrap(), b"two");
        change_acl(&parent, Some("(A;;FW;;;WD)"));
        assert!(read_secret_bytes(&path).is_err());
        assert!(write_secret_bytes(&path, b"bad").is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"two");
    }

    #[test]
    fn broad_and_null_dacls_are_refusals_even_for_replacement() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("keys");
        write_secret_bytes(&path, b"old").unwrap();
        for ace in [Some("(A;;FR;;;WD)"), None] {
            change_acl(&path, ace);
            assert!(read_secret_bytes(&path).is_err());
            assert!(write_secret_bytes(&path, b"bad").is_err());
            assert_eq!(std::fs::read(&path).unwrap(), b"old");
            assert_eq!(root.path().read_dir().unwrap().count(), 1);
        }
    }

    #[test]
    fn lock_handles_exclude_other_opens_and_preserve_safe_existing_acls() {
        use crate::private::custody::open_lock_file;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("lock");
        let lock = open_lock_file(&path).unwrap();
        assert!(open_lock_file(&path).is_err());
        assert!(std::fs::remove_file(&path).is_err());
        drop(lock);
        assert_protected(&path);
        std::fs::write(&path, b"pid").unwrap();
        change_acl(&path, Some("(A;;FR;;;WD)"));
        drop(open_lock_file(&path).unwrap());
        assert!(read_secret_bytes(&path).is_err());
        for ace in [Some("(A;;FW;;;WD)"), None] {
            change_acl(&path, ace);
            assert!(open_lock_file(&path).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), b"pid");
        }
    }

    #[test]
    fn streams_and_reparse_parents_are_refused() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("keys");
        write_secret_bytes(&path, b"old").unwrap();
        assert!(write_secret_bytes(&root.path().join("keys:stream"), b"bad").is_err());
        // Junctions need no symlink privilege. Construct a mount-point reparse
        // buffer with the NT substitute name and an empty display name.
        let junction = root.path().join("alias");
        std::fs::create_dir(&junction).unwrap();
        let dir = File::options()
            .access_mode(GENERIC_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&junction)
            .unwrap();
        let target: Vec<_> = format!(r"\??\{}", root.path().display())
            .encode_utf16()
            .collect();
        let len = u16::try_from(target.len() * 2).unwrap();
        let mut data = vec![3u16, 0xa000, 12 + len, 0, 0, len, len + 2, 0];
        data.extend(target);
        data.extend([0, 0]);
        unsafe {
            check(windows_sys::Win32::System::IO::DeviceIoControl(
                dir.as_raw_handle(),
                0x900a4,
                data.as_ptr().cast(),
                u32::try_from(data.len() * 2).unwrap(),
                null_mut(),
                0,
                &mut 0,
                null_mut(),
            ))
            .unwrap();
        }
        drop(dir);
        let linked = junction.join("keys");
        assert!(PrivateAppendFile::open(&linked).is_err());
        assert!(open_private_reader(&linked).is_err());
        assert!(PrivateAppendFile::open(&root.path().join("keys:stream")).is_err());
        assert_eq!(std::fs::read(&linked).unwrap(), b"old");
        assert!(crate::private::custody::open_lock_file(&linked).is_err());
        assert!(crate::private::custody::open_lock_file(&junction).is_err());
        assert!(load_key_set_if_present(&linked).is_err());
        assert!(write_secret_bytes(&linked, b"bad").is_err());
        assert_eq!(read_secret_bytes(&path).unwrap(), b"old");
    }
}
