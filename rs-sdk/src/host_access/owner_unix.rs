use std::{
    fs, io,
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt},
    },
    path::PathBuf,
};
use tokio::net::{UnixListener, UnixStream};
use uuid::Uuid;

fn uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn directory() -> io::Result<PathBuf> {
    // /tmp is the OS sticky directory. Never follow a pre-planted symlink.
    let dir = PathBuf::from(format!("/tmp/hypercli-owner-{}", uid()));
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        result => result?,
    }
    let meta = fs::symlink_metadata(&dir)?;
    if !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o077 != 0 {
        return Err(io::Error::other("unsafe publisher directory"));
    }
    Ok(dir)
}

pub(super) struct Listener {
    socket: UnixListener,
    path: PathBuf,
    // The persistent directory inode serializes bind/stale cleanup across processes.
    _lock: fs::File,
}

impl Listener {
    pub fn bind(instance: Uuid) -> io::Result<Self> {
        let root = directory()?;
        let dir = root.join(instance.simple().to_string());
        match fs::DirBuilder::new().mode(0o700).create(&dir) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            result => result?,
        }
        let meta = fs::symlink_metadata(&dir)?;
        if !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o077 != 0 {
            return Err(io::Error::other("unsafe publisher endpoint"));
        }
        let lock = fs::File::open(&dir)?;
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let path = dir.join("control");
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_socket() && meta.uid() == uid() => {
                fs::remove_file(&path)?
            }
            Ok(_) => return Err(io::Error::other("unsafe publisher socket")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        Ok(Self {
            socket: UnixListener::bind(&path)?,
            path,
            _lock: lock,
        })
    }

    pub async fn accept(&mut self) -> io::Result<UnixStream> {
        loop {
            let (socket, _) = self.socket.accept().await?;
            if socket.peer_cred()?.uid() == uid() {
                return Ok(socket);
            }
        }
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(super) async fn connect(instance: Uuid) -> io::Result<UnixStream> {
    let socket = UnixStream::connect(
        directory()?
            .join(instance.simple().to_string())
            .join("control"),
    )
    .await?;
    if socket.peer_cred()?.uid() != uid() {
        return Err(io::Error::other("foreign publisher"));
    }
    Ok(socket)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[tokio::test]
    async fn stale_socket_recovers_but_collision_and_symlink_are_untouched() {
        let id = Uuid::new_v4();
        let active = Listener::bind(id).unwrap();
        let path = active.path.clone();
        assert!(Listener::bind(id).is_err());
        assert!(connect(id).await.is_ok());
        drop(active);
        assert!(!path.exists());
        drop(UnixListener::bind(&path).unwrap());
        drop(Listener::bind(id).unwrap());
        let target = tempfile::NamedTempFile::new().unwrap();
        symlink(target.path(), &path).unwrap();
        assert!(Listener::bind(id).is_err());
        assert!(path.is_symlink() && target.path().exists());
        fs::remove_file(&path).unwrap();
        fs::remove_dir(path.parent().unwrap()).unwrap();
    }
}
