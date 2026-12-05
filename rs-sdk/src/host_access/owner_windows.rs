use std::{
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::null_mut,
};
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{LocalFree, HANDLE},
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

    pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        self.socket.connect().await?;
        // Keep ownership continuously, including while servicing this client.
        let next = server(&self.name, &self.sid, false)?;
        Ok(std::mem::replace(&mut self.socket, next))
    }
}

pub(super) async fn connect(instance: Uuid) -> io::Result<NamedPipeClient> {
    let sid = user_sid(unsafe { GetCurrentProcess() })?;
    // SecurityAnonymous prevents an impostor endpoint impersonating the caller.
    let socket = ClientOptions::new()
        .security_qos_flags(0)
        .open(address(&sid, instance))?;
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

    #[tokio::test]
    async fn publisher_collision_preserves_pipe_until_owner_exits() {
        let id = Uuid::new_v4();
        let mut listener = Listener::bind(id).unwrap();
        assert!(Listener::bind(id).is_err());
        let client = connect(id).await.unwrap();
        let accepted = listener.accept().await.unwrap();
        assert!(Listener::bind(id).is_err());
        drop((accepted, client, listener));
        assert!(connect(id).await.is_err());
        assert!(Listener::bind(id).is_ok());
    }
}
