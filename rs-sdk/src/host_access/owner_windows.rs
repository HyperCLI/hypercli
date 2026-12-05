use std::{
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::null_mut,
};
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use tokio::time::{sleep, Duration, Instant};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{
        LocalFree, ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_BUSY,
        ERROR_PIPE_NOT_CONNECTED, HANDLE,
    },
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        },
        GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    },
    System::{
        Pipes::GetNamedPipeServerProcessId,
        Threading::{
            GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
};

fn user_sid(process: HANDLE) -> io::Result<String> {
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(token);
        let mut length = 0;
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut length);
        if length == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut words = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            words.as_mut_ptr().cast(),
            length,
            &mut length,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let user = &*words.as_ptr().cast::<TOKEN_USER>();
        let mut text = null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut count = 0;
        while *text.add(count) != 0 {
            count += 1;
        }
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, count));
        LocalFree(text.cast());
        Ok(sid)
    }
}

fn address(sid: &str, instance: Uuid) -> String {
    format!(r"\\.\pipe\hypercli-owner-{sid}-{instance}")
}

fn server(name: &str, sid: &str, first: bool) -> io::Result<NamedPipeServer> {
    // Protected DACL: no inherited ACEs, access only for the process token's user.
    let sddl: Vec<_> = format!("D:P(A;;GA;;;{sid})\0").encode_utf16().collect();
    unsafe {
        let mut descriptor = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let result = ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                name,
                (&mut attrs as *mut SECURITY_ATTRIBUTES).cast(),
            );
        LocalFree(descriptor);
        result
    }
}

pub(super) struct Listener {
    socket: NamedPipeServer,
    name: String,
    sid: String,
}

impl Listener {
    pub fn bind(instance: Uuid) -> io::Result<Self> {
        let sid = user_sid(unsafe { GetCurrentProcess() })?;
        let name = address(&sid, instance);
        Ok(Self {
            socket: server(&name, &sid, true)?,
            name,
            sid,
        })
    }

    pub async fn bind_after_shutdown(instance: Uuid) -> io::Result<Self> {
        // Mio cancels outstanding reads/connects on Drop. The completion
        // packets still own the old handles until Tokio drives the IOCP.
        // Always request FIRST_PIPE_INSTANCE; access denied is also the
        // normal response to a *live* publisher. Never join its pipe.
        let sid = user_sid(unsafe { GetCurrentProcess() })?;
        let name = address(&sid, instance);
        let until = Instant::now() + Duration::from_secs(1);
        loop {
            match server(&name, &sid, true) {
                Ok(socket) => return Ok(Self { socket, name, sid }),
                Err(e)
                    if matches!(
                        e.raw_os_error().map(|n| n as u32),
                        Some(ERROR_ACCESS_DENIED | ERROR_PIPE_BUSY)
                    ) && Instant::now() < until =>
                {
                    sleep(Duration::from_millis(10)).await;
                }
                Err(e) => return Err(e),
            }
        }
    }

    pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        loop {
            let connected = match self.socket.connect().await {
                Ok(()) => true,
                // A short-lived client may already have closed before accept.
                Err(e)
                    if matches!(
                        e.raw_os_error().map(|n| n as u32),
                        Some(ERROR_NO_DATA | ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED)
                    ) =>
                {
                    false
                }
                Err(e) => return Err(e),
            };
            // Create the successor while we still own the current instance.
            let next = server(&self.name, &self.sid, false)?;
            let previous = std::mem::replace(&mut self.socket, next);
            if connected {
                return Ok(previous);
            }
        }
    }
}

pub(super) async fn connect(instance: Uuid) -> io::Result<NamedPipeClient> {
    let sid = user_sid(unsafe { GetCurrentProcess() })?;
    // SecurityAnonymous prevents an impostor endpoint impersonating the caller.
    let name = address(&sid, instance);
    let mut options = ClientOptions::new();
    options.security_qos_flags(0);
    // Independent CLI processes can open concurrently, before accept has
    // installed the successor. OwnerControl::call bounds the whole exchange.
    let socket = loop {
        match options.open(&name) {
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                sleep(Duration::from_millis(10)).await;
            }
            result => break result?,
        }
    };
    unsafe {
        let mut pid = 0;
        if GetNamedPipeServerProcessId(socket.as_raw_handle(), &mut pid) == 0 {
            return Err(io::Error::last_os_error());
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        let process = OwnedHandle::from_raw_handle(process);
        if user_sid(process.as_raw_handle())? != sid {
            return Err(io::Error::other("foreign publisher"));
        }
    }
    Ok(socket)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        time::timeout,
    };

    #[tokio::test]
    async fn publisher_collision_preserves_pipe_until_owner_exits() {
        let id = Uuid::new_v4();
        let mut listener = Listener::bind(id).unwrap();
        assert!(Listener::bind_after_shutdown(id).await.is_err());
        let mut client = connect(id).await.unwrap();
        let mut accepted = listener.accept().await.unwrap();
        drop(listener);
        // Even the last accepted instance still owns the name. A contender
        // must not divert traffic or join the old publisher as a server.
        assert!(Listener::bind_after_shutdown(id).await.is_err());
        client.write_u8(42).await.unwrap();
        assert_eq!(accepted.read_u8().await.unwrap(), 42);
        drop((accepted, client));
        let mut replacement = Listener::bind_after_shutdown(id).await.unwrap();
        let client = connect(id).await.unwrap();
        let accepted = replacement.accept().await.unwrap();
        assert!(Listener::bind(id).is_err());
        drop((accepted, client, replacement));
    }

    #[tokio::test]
    async fn concurrent_client_waits_for_verified_successor_and_reads_large_reply() {
        let id = Uuid::new_v4();
        let mut listener = Listener::bind(id).unwrap();
        let first = connect(id).await.unwrap();
        let second = connect(id);
        tokio::pin!(second);
        // The first instance is occupied and no successor exists yet.
        assert!(timeout(Duration::from_millis(25), &mut second)
            .await
            .is_err());
        let first_server = listener.accept().await.unwrap();
        let mut second = timeout(Duration::from_secs(2), second)
            .await
            .unwrap()
            .unwrap();
        drop((first, first_server));
        let mut server = listener.accept().await.unwrap();
        let expected = vec![b'x'; 128 * 1024];
        let mut received = vec![0; expected.len()];
        timeout(Duration::from_secs(5), async {
            tokio::try_join!(
                server.write_all(&expected),
                second.read_exact(&mut received)
            )
        })
        .await
        .unwrap()
        .unwrap();
        assert!(received == expected);
    }
}
