use hypercli_sdk::host_access::{run_share_worker, HostPublisher, HostPublisherEvent, Resource};
use std::num::NonZeroU16;
use uuid::Uuid;

const USAGE: &str = "hyper-proxy HOST AGENT_UUID connect PORT\nhyper-proxy HOST AGENT_UUID exec [--cwd DIR] [--timeout SECONDS] [--stdin] -- PROGRAM [ARG...]";

fn operation(args: &[String]) -> Result<Resource, &'static str> {
    if let [kind, port] = args {
        if kind == "connect" {
            return Ok(Resource::Connect {
                port: port.parse().map_err(|_| USAGE)?,
            });
        }
    }
    if args.first().map(String::as_str) != Some("exec") {
        return Err(USAGE);
    }
    let mut args = args[1..].iter();
    let mut cwd = None;
    let mut timeout_seconds = NonZeroU16::new(30).unwrap();
    let mut piped_stdin = false;
    loop {
        match args.next().map(String::as_str) {
            Some("--cwd") => cwd = Some(args.next().ok_or(USAGE)?.clone()),
            Some("--timeout") => {
                timeout_seconds = args.next().ok_or(USAGE)?.parse().map_err(|_| USAGE)?
            }
            Some("--stdin") => piped_stdin = true,
            Some("--") => break,
            _ => return Err(USAGE),
        }
    }
    let argv: Vec<_> = args.cloned().collect();
    if argv.first().is_none_or(String::is_empty) || timeout_seconds.get() > 300 {
        return Err(USAGE);
    }
    Ok(Resource::Exec {
        argv,
        cwd,
        timeout_seconds,
        piped_stdin,
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args == ["--version"] {
        println!("hyper-proxy {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if args == ["--help"] {
        println!("{USAGE}");
        return Ok(());
    }
    if args == ["--share-stdio"] {
        run_share_worker().await?;
        return Ok(());
    }
    let [host, agent, rest @ ..] = args.as_slice() else {
        return Err(USAGE.into());
    };
    let agent = Uuid::parse_str(agent)?;
    let resource = operation(rest)?;
    let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let owner = HostPublisher::register_publish_only_with_helper(
        hypercli_sdk::discover_agents_ws_url()?,
        hypercli_sdk::discover_client_config()?.api_key,
        host,
        events,
        std::env::current_exe()?,
    )
    .await?;
    let publication = owner.publish(agent, resource).await?;
    println!("{}", publication.id);
    loop {
        tokio::select! {
            stop = tokio::signal::ctrl_c() => { stop?; publication.close().await?; break; }
            event = rx.recv() => match event {
                Some(HostPublisherEvent::Request(notice)) => owner.decline(notice.handle).await?,
                Some(HostPublisherEvent::Closed {handle,..} | HostPublisherEvent::Expired {handle}) if handle == publication.id => break,
                None => return Err("publisher disconnected".into()),
                _ => (),
            }
        }
    }
    Ok(())
}
